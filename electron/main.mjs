// Electron main process: owns the Copilot sessions (through the backend, backend/index.mjs) and bridges them to the window over IPC.
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, safeStorage, shell } from "electron";
import { allowsAutomaticCheck, checkCandidates, createFileWatcher, createLocationTable, expandHome, isNetworkLocation, isRemote, localRealpath, passesAutomaticCheck, resolvePreview, resolveTarget } from "./file-access.mjs";
import { isInside, lexicalPath } from "./paths.mjs";
import { attachRendererLog, createFileLog, teeConsole } from "./main-log.mjs";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { lstat, mkdtemp, open as openFile, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBackend, LOGIN_HINT } from "./backend/index.mjs";
import { routePermission, routePlanExit, routeQuestion } from "./permission-route.mjs";
import { commandCall, commandNames } from "./backend/sdk-commands.mjs";
import { createCommsForward } from "./comms-forward.mjs";
import { normalizeCommand, resolveCommand, shellLine } from "./copilot-command.mjs";
import { copilotHome, countUserMessages, isSessionId, messageTimes, readEvents, sessionCreatedAt, sessionDir, sessionStateDir } from "./history.mjs";
import { createContentSearch } from "./content-search.mjs";
import { createLastActivity } from "./last-activity.mjs";
import { createCopilotRuntime, loadCopilotSdk } from "./copilot-runtime.mjs";
import { createQuotaService, createUsagePusher, liveUsageReader, quotaView, readCacheExpiry, readLiveQuota } from "./usage.mjs";
import { autopilotOn, createReplayFilter, normalizeKeeperSettings } from "./cache-keeper.mjs";
import { TURN_CONTENT } from "./session-updates.mjs";
import { isLimitNotice } from "./backend/sdk-limits.mjs";
import { createLimitState, KEEPER_LIMIT_ERROR } from "./credit-limit.mjs";
import { createKeeperOptOut, createKeeperRunner } from "./cache-keeper-runner.mjs";
import { createKeeperMarker } from "./keeper-marker.mjs";
import { EVENTS } from "./hook-file.mjs";
import { createHookStore, otherHooks } from "./hook-store.mjs";
import { createHookReloader } from "./hook-reload.mjs";
import { JobScheduler } from "./scheduler.mjs";
import { scheduleInfo } from "./jobs.mjs";
import { PendingRequests, actionCardOf, answerFields, cardStart, childPrompt, createdText, findModelOption, folderState, linkCardOf, modelForEffort, quitQuestion, reloadWarning, resolveConfig, resolveEffort, unreportedChildren, withDeadline } from "./delegation.mjs";
import { agentChanged, createChainState, createPending, decideForward, fallbackSummary, originOf, relayToolsAfterSet, relayToolsFor } from "./fallback.mjs";
import { createFallbackStore } from "./fallback-store.mjs";
import { fallbackNote, listRelayTools, neededTool, noRelay } from "./relay-tools.mjs";
import { createFallbackState } from "./fallback-state.mjs";
import { createHeldCache, createHoldStore, HELD_KINDS, heldKind } from "./held-replies.mjs";
import { readLinksCache, writeLinksCache } from "./links-cache.mjs";
import { beginPrompt, endPrompt } from "./prompt-count.mjs";
import { normalizePanelMode } from "./activity-panel.mjs";
import { createTierStore, effectiveTier, longContextSwitch, normalizeTier, switchTier, withContextOption } from "./context-tier.mjs";
import { saveSetup } from "./session-setup.mjs";
import { applySettings } from "./settings-patch.mjs";
import { CHILD_PART, DEFAULT_PART, clearPromptDirs, composePrompt, createPromptStore, effectiveChildPart, effectiveDefaultPart, migratePromptDefault, normalizeTemplates } from "./session-prompts.mjs";
import { createRestarter, realEffects, reconnectClients } from "./broker-restart.mjs";
import { runProgram } from "./run-program.mjs";
import { createGit } from "./repo-git.mjs";
import { createRecordStore } from "./repo-records.mjs";
import { createRepoTracker } from "./repo-track.mjs";
import { createChanges } from "./repo-changes.mjs";
import { createFileTree } from "./file-tree.mjs";
import { createFileEdit } from "./file-edit.mjs";
import { createFileWriter } from "./file-write.mjs";
import { createMerger } from "./merge-text.mjs";
import { createChangesSearch } from "./changes-search.mjs";
import { startLists } from "./start-lists.mjs";
import { createDiscoveryState, createPinStore, helperPart, normalizeLocalModels } from "./local-models.mjs";
import { isLocalModelId } from "./backend/sdk-local.mjs";
import { loadBuildInfo, shortCommit } from "./build-info.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
/** This build: version, commit, build date (build-info.json from `npm run dist`, else read from the checkout). */
const buildInfo = loadBuildInfo(here, { version: app.getVersion(), packaged: app.isPackaged });

// A UI-check run (scripts/ui-check/driver.mjs sets COPILOT_RELAY_UI_CHECK=1 on Windows; a packaged app never reads
// it). The checks run on the user's own desktop while they work, so the window must not take the focus or cover
// anything (see createWindow), and notifications only go to the log (see notification). Off the screen Chromium
// counts the window as occluded and stops drawing it (requestAnimationFrame never fires): the switch, set before the
// app is ready (so before the first await), keeps it drawing.
const UI_CHECK = !app.isPackaged && process.env.COPILOT_RELAY_UI_CHECK === "1";
if (UI_CHECK) app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

let win = null;
// the window's page loads, counted at the start of each (a reload starts a new one): an answer for the page before
// it reaches nobody (sessions:setConfig, a model switch's question)
let windowLoad = 0;
let scheduler = null;
const open = new Map(); // sessionId -> { handle, cwd, relay, configOptions (the handle's), chain, parentSessionId?, reported?, adopted?, replaying? }
const pendingRequests = new PendingRequests(); // delegated-session requests waiting for the user's answer
// requests whose Approve is starting the child (delegation:answer): requestId -> { parentSessionId, cut }. A cut in
// place that removes such a card marks it (followCut): a start that then fails ends the request instead of opening
// it again, since no card is left to answer it and the model no longer knows it asked
const answering = new Map();
// reopen cards shown and not answered yet (requestId -> the reopen:request payload): the broker asks again only when
// the sender registers anew, so after a window reload main shows them again (see sessions:open)
const reopenCards = new Map();
// link cards (adopt_session, release_session) shown and not answered yet (requestId -> the link:request payload),
// kept like reopenCards: the broker asks again when the parent registers anew
const linkCards = new Map();
// action cards (close, pin, unpin, delete a session) shown and not answered yet (requestId -> the action:request payload)
const actionCards = new Map();

// relay-client.mjs is copied from ../extension by `npm start` / `npm run dist`; without it the relay is off
const { RelayClient } = await import("./relay-client.mjs").catch(() => ({}));

// ---------- environment ----------

// Apps started from Finder / the Dock / a desktop launcher get a minimal PATH, so `copilot`
// (Homebrew, npm global, ~/.local/bin) would not be found. Take PATH from the user's login shell.
function fixPath() {
  if (process.platform === "win32") return;
  const sh = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  try {
    const out = execFileSync(sh, ["-ilc", 'printf "__PATH__%s__PATH__" "$PATH"'], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const m = out.match(/__PATH__(.*)__PATH__/s);
    if (m?.[1]) {
      const merged = new Set([...m[1].split(":"), ...(process.env.PATH ?? "").split(":")].filter(Boolean));
      process.env.PATH = [...merged].join(":");
    }
  } catch {
    /* keep the inherited PATH */
  }
}

const settingsFile = () => path.join(app.getPath("userData"), "settings.json");
function loadSettings() {
  try {
    return JSON.parse(readFileSync(settingsFile(), "utf8"));
  } catch {
    return {};
  }
}
function saveSettings(s) {
  mkdirSync(path.dirname(settingsFile()), { recursive: true });
  writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
}
/** The Settings command, else $COPILOT_PATH, else `copilot`, with where it comes from (see copilot-command.mjs). */
const settingsCommand = () => resolveCommand({ settings: loadSettings().copilotCommand, envPath: process.env.COPILOT_PATH });

// Context window per session (200k / 1M): an override per session, else the Settings default (see context-tier.mjs)
const tiers = createTierStore(path.join(app.getPath("userData"), "context-tiers.json"));
const holds = createHoldStore(path.join(app.getPath("userData"), "held-replies.json"));
const fallbackSwitches = createFallbackStore(path.join(app.getPath("userData"), "fallback-approval.json"));
/** Does the forward of this session's reply wait for approval: its own switch, else the Settings default (on). */
const fallbackApproval = (sessionId) => fallbackSwitches.get(sessionId) ?? loadSettings().approveFallback !== false;
// forwarded replies waiting for that approval, per session; kept on disk (fallback-pending.json), so a restart does not
// lose them (see fallback.mjs). Kept while the session is closed (its view reopened, a restart, a process that ended):
// the reopened view shows them again. A cut of the history (delete from a message, an edit), a delete of the session
// and a session no longer in Copilot's state (fallback:list) drop them.
const pendingForwards = createPending({
  file: path.join(app.getPath("userData"), "fallback-pending.json"),
  onChange: (sessionId, count) => send("fallback:pending", { sessionId, count }),
});
// which sessions' current agent has no relay tools (the sidebar and the communication panel mark them)
const fallbackState = createFallbackState(path.join(app.getPath("userData"), "fallback-state.json"));
const heldCache = createHeldCache();
const HELD_NOTICE = { child: "A sub-session replied", parent: "Your parent session sent a message", other: "Another session sent a message" };
const sessionTier = (sessionId) => effectiveTier(tiers.get(sessionId), loadSettings().contextTier);
/** The config options as the window gets them: Copilot's own plus the Context select. */
// the Context select shows the tier Copilot runs with when it differs (the handle's liveTier). Its wording speaks of a
// restart only while the handle cannot switch the tier live (capabilities.liveContextTier: an SDK handle always can)
const viewConfig = (sessionId, configOptions) => {
  const handle = open.get(sessionId)?.handle;
  return withContextOption(configOptions, tiers.get(sessionId), loadSettings().contextTier, handle?.liveTier, handle?.capabilities?.liveContextTier === true);
};
/** A set's answer as the window gets it: the options (an array), or an object whose `configOptions` are (a model
 *  switch's question, `confirm`, and the answers to it, task 4.1), through viewConfig. */
const viewSet = (sessionId, res) => {
  if (Array.isArray(res)) return viewConfig(sessionId, res);
  if (!res || typeof res !== "object") return res;
  return Array.isArray(res.configOptions) ? { ...res, configOptions: viewConfig(sessionId, res.configOptions) } : res;
};
// The system prompt per session: the Settings parts plus the session's own part, given to each session in an
// instructions folder of its own under promptRoot/run (see session-prompts.mjs)
const prompts = createPromptStore(path.join(app.getPath("userData"), "session-prompts.json"));
// The session's own Copilot command, kept the same way (see copilot-command.mjs)
const commands = createPromptStore(path.join(app.getPath("userData"), "session-commands.json"), "session-commands");
// The local Ollama model a session is pinned to, and the last look for local models (see local-models.mjs; design
// 2026-12-05-ollama-local-models, 5.1-5.4)
const pins = createPinStore(path.join(app.getPath("userData"), "local-pins.json"));
const discovery = createDiscoveryState(path.join(app.getPath("userData"), "local-discovery.json"));
// Sessions whose prompt cache the keeper leaves alone (see cache-keeper-runner.mjs)
const keeperOptOut = createKeeperOptOut(path.join(app.getPath("userData"), "cache-keeper.json"));
/** The command a start of this session's Copilot uses: its own, else Settings (then $COPILOT_PATH, then `copilot`). */
const commandFor = (sessionId) => resolveCommand({ own: commands.get(sessionId), settings: loadSettings().copilotCommand, envPath: process.env.COPILOT_PATH });
const promptRoot = path.join(app.getPath("userData"), "session-prompts");

// Changes browser: the repositories each session worked in, recorded from its live tool calls (see repo-track.mjs),
// and what the window reads of them (repo-changes.mjs). Git is read-only; the trigger's calls get 5 s, the window's 10 s.
// The trigger follows the agent's paths, and the window's periodic check follows the recorded roots, so both have the
// automatic-check rule. It is the one `allow` of changes, also for a repository added by hand.
const records = createRecordStore(path.join(app.getPath("userData"), "session-repos.json"));
const tracker = createRepoTracker({ store: records, git: createGit(runProgram, { timeoutMs: 5000 }), allow: allowAutomatic });
// The file tree of a session's folder (file-tree.mjs). The window names the folder: only one that main has from a session.
const fileTree = createFileTree({ knows: (cwd) => knownFolders.has(cwd), table: () => locations.get(), git: createGit(runProgram) });
const changes = createChanges({ store: records, git: createGit(runProgram), createdAt: sessionCreatedAt, allow: allowAutomatic, tree: fileTree });

function friendly(err) {
  const msg = String(err?.message ?? err);
  if (err?.startFailure) return msg; // the backend's start already explained it
  if (backend.needsLogin(err) && !msg.includes(LOGIN_HINT)) return `${msg}\n\n${LOGIN_HINT}`;
  return msg;
}

// ---------- copilot-relay ----------
//
// The app does what the extension does in a terminal (and keeps the extension out of the Copilot it starts, which may
// load it: COPILOT_RELAY_MANAGED, see copilotEnv): it registers each open session with the relay
// broker under the same key (cli:<sessionId>, so the session keeps its relay name) and gives Copilot the relay tools as an MCP server. The MCP URL needs the identity
// before the create returns the session ID, so it carries a random alias that the broker maps to the key.

function relayConfig() {
  const home = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
  let cfg = {};
  try {
    cfg = JSON.parse(readFileSync(path.join(home, "extensions", "copilot-relay", "config.json"), "utf8"));
  } catch {}
  const devScript = path.join(here, "..", "server.mjs"); // running from the repo
  return {
    enabled: Boolean(RelayClient) && loadSettings().relay !== false,
    url: (process.env.COPILOT_RELAY_URL || cfg.url || `http://127.0.0.1:${process.env.COPILOT_RELAY_PORT || 7777}`).replace(/\/$/, ""),
    brokerScript: [cfg.brokerScript, devScript].find((p) => p && existsSync(p)) ?? null,
    nodePath: cfg.nodePath && existsSync(cfg.nodePath) ? cfg.nodePath : null,
  };
}

/** The relay's MCP server for a new or opened session ({ name, url, headers }, null when the relay is off), plus the
 *  alias to register later. */
function relayPrepare() {
  const cfg = relayConfig();
  if (!cfg.enabled) return { cfg, alias: null, server: null };
  const alias = `app:${randomUUID()}`;
  return { cfg, alias, server: { name: "relay", url: `${cfg.url}/mcp?peer=${encodeURIComponent(alias)}`, headers: {} } };
}

// one forwarder for the whole app: every open session's client gets the same pushed event, the window once
const forwardComms = createCommsForward({ send: (channel, payload) => send(channel, payload) }); // `send` is defined further down

function relayStart(sessionId, cwd, relay, { name, parentKey } = {}) {
  const { cfg, alias } = relay ?? {}; // none when the backend never asked for the relay
  if (!alias) return null;
  const status = (extra = {}) => send("relay:status", { sessionId, name: client.name, connected: client.connected, parentSessionId: open.get(sessionId)?.parentSessionId ?? null, ...extra });
  const client = new RelayClient({
    url: cfg.url,
    key: `cli:${sessionId}`,
    alias,
    cwd,
    name,
    parentKey,
    brokerScript: cfg.brokerScript,
    nodePath: cfg.nodePath,
    caps: ["links", "actions"], // this app shows link cards (adopt_session, release_session) and action cards
    // `human` is set by the broker (true only for messages typed by a person in the relay GUI), not by the sender's name
    // human: true/false from this broker, undefined from an older one (the renderer then falls back to the sender name)
    onMessage: (m) => {
      // fromChild / heldAs are set by the broker: such a message waits for the user's approval. fromKey: the sender's
      // peer key, the reply fallback's recipient (none for the broker's own notices)
      const payload = { sessionId, from: m.from, fromKey: m.fromKey, human: m.human, text: m.text, prompt: m.prompt, fromCwd: m.fromCwd, deliveryId: m.deliveryId, wake: m.wake, fromChild: m.fromChild === true, heldAs: m.heldAs, redelivered: m.redelivered === true, arrivedAt: Date.now() };
      if (send("relay:message", payload)) console.info(`[relay ${sessionId}] message ${m.deliveryId ?? "(no id)"} handed to the window`);
      else console.warn(`[relay ${sessionId}] message ${m.deliveryId ?? "(no id)"} from ${m.from}: no window to show it`);
      // cached whatever the switch says; the notification is only for a message that really waits (none for a person's)
      const kind = heldKind(payload);
      if (kind && m.deliveryId && heldCache.add(sessionId, payload) && holds.get(sessionId)[kind] && HELD_NOTICE[kind]) {
        notifyIfUnfocused(HELD_NOTICE[kind], `${m.from} → ${client.name}`);
      }
    },
    onComms: forwardComms,
    onSessionRequest: (req) => sessionRequested(sessionId, req).catch((e) => console.warn(`[delegation] session_request: ${e.message}`)),
    onReported: () => {
      const entry = open.get(sessionId);
      if (entry?.relay === client) entry.reported = true;
    },
    // every registration, also after a reconnect or a resume: the broker's record of the link is the durable one
    onRegistered: (_name, payload) => {
      const entry = open.get(sessionId);
      if (entry?.relay === client) {
        entry.parentSessionId = payload?.parentKey?.replace(/^cli:/, "");
        entry.reported = Boolean(payload?.reported);
        entry.adopted = Boolean(payload?.adopted);
        client.state(entry.working); // restore activity after a broker restart, also between root turns
      }
      status();
      markRegistered();
      refreshLinks(); // also after a broker restart, whose links_changed this client may have missed
    },
    onRenamed: () => status(),
    onReopenRequest: (req) => reopenRequested(sessionId, req),
    onLinkRequest: (req) => linkRequested(sessionId, req),
    onActionRequest: (req) => actionRequested(sessionId, req),
    onInsertInput: (p) => insertInput(p),
    // the user linked or released this session (adopt_session, release_session): parentKey null when released
    onParentChanged: ({ parentKey, adopted } = {}) => {
      const entry = open.get(sessionId);
      if (entry?.relay === client) {
        entry.parentSessionId = parentKey?.replace(/^cli:/, "");
        entry.reported = false;
        entry.adopted = Boolean(adopted);
      }
      status({ parentChanged: true });
      refreshLinks();
    },
    onLinksChanged: () => refreshLinks(),
    log: (note) => {
      console.info(`[relay ${sessionId}] ${note}`);
      status({ note });
    },
    trace: (text) => console.info(`[relay ${sessionId}] ${text}`),
  });
  let markRegistered;
  client.registered = new Promise((resolve) => (markRegistered = resolve));
  client.start();
  return client;
}

/** Sends to the window; false when there is none (closed, or not made yet). */
const send = (channel, payload) => {
  if (!win || win.isDestroyed()) return false;
  win.webContents.send(channel, payload);
  return true;
};

// ---------- sub-session tree ----------
//
// The broker owns the links (who started whom, tasks, reports). The window shows them from a cache in userData until
// a fresh GET /api/links answers; every links_changed from any session's relay client fetches them again.

const linksCacheFile = () => path.join(app.getPath("userData"), "links-cache.json");
const LINKS_DEBOUNCE_MS = 200;
let linksTimer = null;
let linksSeq = 0; // a slow answer must not overwrite a newer one

/** Fetch the links soon (debounced), cache them and send them to the window. */
function refreshLinks() {
  clearTimeout(linksTimer);
  linksTimer = setTimeout(() => loadLinks().catch((e) => console.warn(`[links] ${e.message}`)), LINKS_DEBOUNCE_MS);
}

async function loadLinks() {
  const cfg = relayConfig();
  if (!cfg.enabled) return;
  const seq = ++linksSeq;
  const client = [...open.values()].find((e) => e.relay)?.relay;
  const state = client ? await client.fetchLinkState() : await brokerGetLinks(cfg.url);
  if (!Array.isArray(state.links)) throw new Error("the broker answered without a links array");
  if (seq !== linksSeq) return;
  send("links:update", state);
  try {
    writeLinksCache(linksCacheFile(), state); // only the start-up view uses it: a failed write must not block the update
  } catch (e) {
    console.warn(`[links] cache: ${e.message}`);
  }
}

async function brokerGetLinks(url) {
  const r = await fetch(`${url}/api/links`);
  if (!r.ok) throw new Error(`broker answered ${r.status}`);
  const body = await r.json();
  const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
  return { links: body.links, held: obj(body.held), heldByKind: obj(body.heldByKind) };
}

/** GET JSON from the broker without an open session; throws an Error with `status` on a non-2xx answer. */
async function brokerGetJson(route) {
  const cfg = relayConfig();
  if (!cfg.enabled) throw new Error("The relay is switched off in this app.");
  let r;
  try {
    r = await fetch(cfg.url + route);
  } catch (e) {
    throw new Error(`The relay broker at ${cfg.url} could not be reached (${e.cause?.message ?? e.message}).`);
  }
  if (!r.ok) throw Object.assign(new Error(`The relay broker answered HTTP ${r.status}.`), { status: r.status });
  return r.json();
}

/** POST to the broker without an open session (forget / missing take `cli:` keys); throws readable text. */
async function brokerPost(route, body) {
  const cfg = relayConfig();
  if (!cfg.enabled) throw new Error("The relay is switched off in this app.");
  let r;
  try {
    r = await fetch(cfg.url + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch (e) {
    throw new Error(`The relay broker at ${cfg.url} could not be reached (${e.cause?.message ?? e.message}).`);
  }
  if (!r.ok) {
    const error = await r.json().then((j) => j?.error, () => null);
    throw new Error(`The relay broker refused the request: ${error ?? `HTTP ${r.status}`}.`);
  }
  return r.json().catch(() => null); // the answer body, null when there is none (204)
}

function linkKeys(keys) {
  if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string")) throw new Error("keys must be an array of strings");
  return keys;
}

/** The session's link to its parent in the cached link tree ({ parent, adopted }), or null: not a child, or the
 *  cache does not know it (missing or unreadable: the session starts without the child part). */
function childLinkOf(sessionId) {
  const link = readLinksCache(linksCacheFile()).links.find((l) => l?.key === `cli:${sessionId}` && l.parent && !l.parentDeleted);
  return link ? { parent: link.parent, adopted: link.adopted === true } : null;
}

/** The default part a session starts with: the Settings text, else the built-in one when the relay is on. */
const defaultPartOf = (s) => effectiveDefaultPart(s.promptDefault, { relay: relayConfig().enabled });

/** The prompt the session is opened with: own defaults to the stored part, isChild to its link. */
function promptFor(sessionId, { own = prompts.get(sessionId), isChild = childLinkOf(sessionId) !== null } = {}) {
  const s = loadSettings();
  // the helper line follows Settings alone, also when the last look for local models did not find the helper
  return composePrompt({ defaultPart: defaultPartOf(s), childPart: effectiveChildPart(s.promptChild), helperPart: helperPart(normalizeLocalModels(s.localModels)), own, isChild });
}

// the cached snapshot at once; the fresh one follows as links:update
handle("links:get", async () => {
  const cached = readLinksCache(linksCacheFile());
  refreshLinks();
  return cached;
});
// the user removed these sessions from the tree / they no longer exist in Copilot's session list
for (const [channel, route] of [["links:forget", "/api/links/forget"], ["links:missing", "/api/links/missing"]]) {
  handle(channel, async (keys) => {
    await brokerPost(route, { keys: linkKeys(keys) });
    refreshLinks(); // the broker also says links_changed, but only to sessions that are connected
  });
}

// ---------- connections ----------

const START_TIMEOUT_MS = Number(process.env.COPILOT_RELAY_START_TIMEOUT_MS) || 60_000; // the variable is for the UI checks
const CHILD_SETUP_TIMEOUT_MS = 30_000; // from the approval until the child's agent and model are set
const SETUP_TIMEOUT_TEXT = `Copilot did not answer within ${CHILD_SETUP_TIMEOUT_MS / 1000} seconds.`;

// The Copilot runtimes, one per command: the sessions' (through the backend) and the live quota's
// COPILOT_RELAY_SDK_MODULE swaps the SDK for a test double (electron/test/fixtures/sdk/scripted-sdk.mjs), for the
// UI checks; a packaged app never reads it
const testSdk = !app.isPackaged && process.env.COPILOT_RELAY_SDK_MODULE;
if (testSdk) console.log(`[runtime] a test SDK module is in use: ${testSdk}`);
const runtime = createCopilotRuntime(testSdk ? { loadSdk: () => loadCopilotSdk() } : {});

// Copilot itself: its sessions and its session list (see backend/). Main reaches Copilot only through this object and
// the session handles it gives out.
// localModels: whether a session looks for local Ollama models; onLocalDiscovery: the latest result, for Settings
const backend = createBackend({
  runtime,
  settingsCommand,
  promptRoot,
  startTimeoutMs: START_TIMEOUT_MS,
  setupTimeoutText: SETUP_TIMEOUT_TEXT,
  localModels: () => normalizeLocalModels(loadSettings().localModels),
  onLocalDiscovery: (r) => discovery.set(r),
});

/** Stop a handle (a failed start, quitting): its close(), not awaited. */
const stopHandle = (h) => h.close().catch(() => {});

// context/credits/quota figures for the window, debounced per session
// The live quota comes from a Copilot CLI the runtime starts on demand (one at a time, stopped on quit)
const quota = createQuotaService({
  readLive: () => readLiveQuota({ runtime, command: settingsCommand().command }),
  onChange: (state) => send("quota:update", quotaView(state)),
});
const usage = createUsagePusher({
  send: (sessionId, view) => send("usage:update", { sessionId, view }),
  readSession: liveUsageReader({ live: (sessionId) => open.get(sessionId)?.handle.usageMetrics() ?? null }),
  quota: () => quota.get(),
});

// Session folders seen so far: together with the home folder the only places a file mention is checked without a click
const knownFolders = new Set();

// ---------- cache keeper ----------
//
// Keep-alive pings and an automatic /compact before an idle session's prompt cache expires (see cache-keeper.mjs for
// the rules, cache-keeper-runner.mjs for the timers). Main gives it the facts of an open session and runs its turns.

/** COPILOT_RELAY_KEEPER_LEADS_MS="ping,countdown,compact,late" and COPILOT_RELAY_KEEPER_RETRY_MS: shorter times, for
 *  the UI checks only. A malformed value keeps the defaults. */
function keeperTestTimes(env = process.env) {
  const n = String(env.COPILOT_RELAY_KEEPER_LEADS_MS ?? "").split(",").map((x) => (x.trim() === "" ? NaN : Number(x)));
  const ok = (x) => Number.isFinite(x) && x >= 0;
  const retry = env.COPILOT_RELAY_KEEPER_RETRY_MS?.trim() ? Number(env.COPILOT_RELAY_KEEPER_RETRY_MS) : NaN;
  return {
    leads: n.length === 4 && n.every(ok) ? { ping: n[0], countdown: n[1], compact: n[2], late: n[3] } : undefined,
    retry: ok(retry) ? { ms: retry } : undefined,
  };
}

/** Whether a session's Copilot waits for the user's answer: a permission request, a question of the agent (design
 *  5.1), a plan-mode exit request (5.2) or a model switch question (task 4.1, the SDK handle's modelQuestion) not
 *  answered. A subagent's may outlive its turn. */
const waitsForUser = (handle) =>
  Boolean(handle) && (handle.pendingPermissions > 0 || handle.pendingQuestions > 0 || handle.pendingPlanExits > 0 || Boolean(handle.modelQuestion));

/** What the keeper's rules need to know of a session. One that is not open counts as busy: nothing is armed for it.
 *  So does one whose history is being cut (historyBusy): a ping during the truncate's read would run under the cut. */
function keeperFacts(sessionId) {
  const e = open.get(sessionId);
  if (!e) return { busy: true, replaying: false, contextUsed: undefined, modelId: null, parent: false };
  const card = pendingRequests.hasParent(sessionId) || [...reopenCards.values(), ...linkCards.values(), ...actionCards.values()].some((c) => c.sessionId === sessionId);
  return {
    // Autopilot goes on working by itself after a turn: a ping would start autonomous work nobody watches (V23)
    // A background agent's tool call during a ping would abort the whole session (stopKeeperTurn).
    busy: Boolean(e.prompting) || Boolean(e.handle.busy) || waitsForUser(e.handle) || e.handle.runningAgents.length > 0 || card || autopilotOn(e.configOptions) || historyBusy.has(sessionId),
    replaying: Boolean(e.replaying),
    contextUsed: e.contextUsed,
    modelId: findModelOption(e.configOptions)?.currentValue ?? null,
    // a child that has not reported back yet: open here, or its reply waits for the user's approval
    parent: [...open.values()].some((c) => c.parentSessionId === sessionId && !c.reported) || heldCache.list(sessionId).some((m) => heldKind(m) === "child"),
  };
}

/** A stray tool call (or permission request, question or plan-mode exit request) in a keeper turn: the turn is
 *  stopped, the user is away. */
function stopKeeperTurn(sessionId, entry, turn) {
  turn.toolCalled = true;
  if (turn.stopped) return;
  turn.stopped = true;
  cancelTurn(sessionId, entry);
}

// Tells the hooks of the Hooks section that a turn is the keeper's, so they skip it (design 2026-12-29-hooks-settings, 5)
const keeperMarker = createKeeperMarker({ copilotHome });

/** The keeper's own turn (a ping, or a compaction with `text` as its instructions), run the way slashRename runs a
 *  rename. While `entry.keeping` is set its updates and permission requests stay out of the window and the changes
 *  tracker (see attach). */
async function keeperRun(sessionId, text, kind) {
  const entry = open.get(sessionId);
  if (!entry) return { text: "", toolCalled: false, error: "The session is not open." };
  const turn = { kind, text: "", toolCalled: false, stopped: false, limited: false };
  entry.keeping = turn;
  // work Copilot does by itself after this turn (the handle's `busy`) is nobody's turn: it starts no new pause
  // (see attach) until a prompt of the window or the relay runs
  entry.afterKeeper = true;
  if (beginPrompt(entry)) reportActivity(sessionId, entry);
  let error = null;
  let compacted = null;
  try {
    keeperMarker.set(sessionId);
    if (kind === "compact") compacted = await entry.handle.compact(text);
    else await entry.handle.prompt([{ type: "text", text }]);
  } catch (e) {
    error = friendly(e);
  } finally {
    keeperMarker.clear(sessionId); // first: the turn after this one has its hooks
    if (entry.keeping === turn) entry.keeping = null;
    if (endPrompt(entry)) {
      reportActivity(sessionId, entry);
      if (open.get(sessionId) === entry) usage.refresh(sessionId);
    }
  }
  // what Copilot said: its reply as it streamed; when no reply streams (the SDK's history.compact),
  // the backend's own line, which the keeper's notice reads the removed messages from
  const said = turn.text || (kind === "compact" && typeof compacted?.text === "string" ? compacted.text : "");
  // Copilot did not confirm the compaction: its reply says why (e.g. too little to compact)
  if (!error && kind === "compact" && !compacted?.success) error = said.trim().slice(0, 300) || "Copilot did not confirm it.";
  // the credit limit stopped it (watchLimit): the runner ends the pause, and the keeper stays off while the card is there
  if (turn.limited) {
    error = KEEPER_LIMIT_ERROR;
    if (open.get(sessionId) === entry) send("session:notice", { sessionId, text: `Keep cache: ${KEEPER_LIMIT_ERROR}` });
  }
  return { text: said, toolCalled: turn.toolCalled, error };
}

/** The keeper is on in Settings, this session is not opted out and not pinned to a local model (no premium cache to
 *  keep; a held session's pings would wait in the backend). */
const keeperOn = (sessionId) => normalizeKeeperSettings(loadSettings().cacheKeeper).enabled && !keeperOptOut.get(sessionId) && !pins.get(sessionId);

const keeper = createKeeperRunner({
  settings: () => normalizeKeeperSettings(loadSettings().cacheKeeper),
  // a session pinned to a local model counts as opted out: no premium cache to keep (see keeperOn); so does one over
  // its credit limit, whose pings and compactions Copilot would refuse
  optedOut: (sessionId) => keeperOptOut.get(sessionId) || Boolean(pins.get(sessionId)) || Boolean(open.get(sessionId)?.limit.blocked()),
  facts: keeperFacts,
  readExpiry: (sessionId, modelId) => readCacheExpiry(sessionId, { modelId }),
  run: keeperRun,
  emit: send,
  now: Date.now,
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle),
  ...keeperTestTimes(),
});

/** The window and the relay show work until the last prompt, autonomous turn and sub-agent have all ended.
 *  session:activity follows the SDK turn rules (design 3.5) and hides the keeper's own prompt from the window.
 *  A replaced handle cannot update a new one. */
function reportActivity(sessionId, entry, change) {
  if (open.get(sessionId) !== entry) return;
  const agents = entry.handle.runningAgents;
  const turn = entry.autonomous || Boolean(entry.prompting && !entry.keeping);
  const working = Boolean(entry.prompting || entry.autonomous || agents.length);
  if (working !== entry.working) {
    entry.working = working;
    entry.relay?.state(working);
    if (!working) hookReloader.sessionIdle(sessionId); // hooks changed during the turn
  }
  // The turn clock survives window reloads. Background agents can keep the session working between turns.
  entry.turnSince = turn ? entry.turnSince ?? Date.now() : null;
  send("session:activity", { sessionId, turnSince: entry.turnSince, agents, change });
  // The last agent's end (including a session.idle cleanup) lets the keeper schedule its next action.
  if (change && !agents.length) keeper.replan(sessionId);
}

/** A step of the session's credit limit state; the keeper is planned again when the session gets or stops being blocked
 *  (not for a "continue" answer, see limit:answer). */
function changeLimit(sessionId, entry, step) {
  const was = entry.limit.blocked();
  const result = step(entry.limit);
  if (entry.limit.blocked() !== was) keeper.replan(sessionId);
  return result;
}

/** The session's credit limit and the card of a reached one, to the window (session:limit): once now, as a view the
 *  window keeps (a restart in place) may show those of the handle before it, then at every change. */
function watchLimit(sessionId, entry) {
  const { handle } = entry;
  const tell = (step) => {
    if (open.get(sessionId) !== entry) return;
    changeLimit(sessionId, entry, step);
    send("session:limit", { sessionId, ...entry.limit.view() });
  };
  tell((state) => state.changed(handle.creditLimit));
  handle.on("creditLimit", ({ limit }) => tell((state) => state.changed(limit)));
  // it comes at once with `used` null, before the turn ends, and again with the figure, which may be read after the
  // turn: what the first word said of its turn holds for both. Sent before the prompt's answer, it may still reach the
  // window after it (an invoke's answer can overtake events): the window asks limit:get at the turn's end
  let word = null;
  handle.on("limitReached", ({ kind, limit, used }) => {
    if (open.get(sessionId) !== entry) return;
    if (used === null) {
      const turn = entry.keeping;
      if (turn) turn.limited = true;
      const { seq, origin } = entry.chain.snapshot();
      // nothing waits for a keeper turn, and it is in no chain
      word = turn
        ? { kind: "finished", from: null, chain: null }
        : { kind, from: origin?.kind === "relay" ? recipientName(entry, origin) : null, chain: seq === null ? null : { id: seq, origin } };
    }
    tell((state) => state.reached({ ...word, limit, used }));
    if (used === null) notifyIfUnfocused("A session reached its credit limit", "Open Copilot Sessions to raise it or stop.");
  });
}

/** Wire a session's handle to the window. The caller calls handle.start() after this. */
function attach(sessionId, handle, cwd, relay, link) {
  if (cwd) knownFolders.add(cwd);
  const entry = {
    handle,
    cwd,
    working: false,
    autonomous: false,
    stops: 0, // the user's Stops (sessions:cancel): a prompt that still waits compares them
    relay: relayStart(sessionId, cwd, relay, link),
    chain: createChainState(),
    limit: createLimitState(),
    get configOptions() {
      return handle.configOptions; // Copilot's own, without the Context select
    },
  };
  open.set(sessionId, entry);
  readGitRoot(entry);
  // one path for live and replayed updates (see sessions:new)
  entry.update = (u) => {
    // the names and aliases of Copilot's slash commands, which sessions:prompt runs as commands (design 4.3)
    if (u?.sessionUpdate === "available_commands_update") entry.commandNames = commandNames(u.availableCommands);
    if (u?.sessionUpdate === "session_info_update" && u.title) entry.title = u.title; // the window's title: a fork is named after it
    if (u?.sessionUpdate === "mcp_servers_update") entry.mcp = u; // sent again to a window that reloaded (resumeSession)
    if (u?.sessionUpdate === "usage_update") {
      entry.contextUsed = u.used; // for the cache keeper's minimum context
      if (open.get(sessionId) === entry) usage.context(sessionId, { used: u.used, size: u.size });
    }
    // the handle has stored the options already (and told a change of Copilot's own context option as `tier`)
    if (u?.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) checkAgent(sessionId, entry, u.configOptions);
    if (u?.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) u = { ...u, configOptions: viewConfig(sessionId, u.configOptions) };
    // a keeper turn leaves no trace: its turn content stays out of the window, nothing reaches the changes tracker,
    // and a tool call stops it. Session state (config, commands, title) still reaches the window.
    const turn = entry.keeping;
    if (turn) {
      if (u?.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string" && !isLimitNotice(u.content.text)) turn.text += u.content.text;
      if (u?.sessionUpdate === "tool_call") stopKeeperTurn(sessionId, entry, turn);
      if (!TURN_CONTENT.has(u?.sessionUpdate)) send("session:update", { sessionId, update: u });
      return;
    }
    // replayed keep-alive pings and their turns, and the replayed /compact reply line
    if (entry.replaying && !entry.replayFilter.pass(u)) return;
    if (!entry.replaying) entry.chain.update(u); // the reply fallback: live turns only (a keeper turn returned above)
    send("session:update", { sessionId, update: u });
    if (!entry.replaying) tracker.update(sessionId, cwd, u); // a replayed history is not new work
  };
  handle.on("update", (u) => entry.update(u));
  // Copilot changed its own context option by itself (a model change, a late answer): see followNativeTier
  handle.on("tier", ({ tier }) => followNativeTier(sessionId, tier));
  // a model call was counted, also a sub-agent's, which gives no usage_update: the header's credits follow it
  handle.on("usage", () => {
    if (open.get(sessionId) === entry) usage.refresh(sessionId);
  });
  reportActivity(sessionId, entry); // clear the previous handle's activity on an in-place restart
  handle.on("agents", (change) => reportActivity(sessionId, entry, change));
  // a turn the app did not start (the handle's `busy`): as for a prompt of the
  // window, the keeper's pause ends and the turn's end starts a new one with the checkpoint it wrote, and the meter
  // reads the session's figures again
  handle.on("busy", ({ busy }) => {
    if (open.get(sessionId) !== entry) return;
    entry.autonomous = busy;
    reportActivity(sessionId, entry);
    // except work that follows a keeper turn by itself (Autopilot going on after a ping): its end starts no new
    // pause, or ping, autonomous work and ping again would repeat while the session is open (V23)
    if (busy) {
      keeper.activity(sessionId);
      if (!entry.afterKeeper && keeperOn(sessionId)) keeper.turnStarted(sessionId);
    } else {
      usage.refresh(sessionId);
      if (!entry.afterKeeper) keeper.turnEnded(sessionId);
    }
  });
  // a line for the session's log from the backend
  handle.on("notice", ({ text }) => send("session:notice", { sessionId, text }));
  // the session moved to a local model ({ modelId }), or the owner chose a Copilot one ({ modelId: null }): its pin
  handle.on("local", ({ modelId }) => {
    pins.set(sessionId, modelId);
    keeper.replan(sessionId); // the pin decides whether the keeper acts: a timer armed before it goes, or one comes
  });
  // its turns wait for its local model (held) or run again; the backend's notice says it once, the window keeps the state.
  // A new handle starts unheld: a view the window keeps (a restart in place) drops the line of the handle before it
  send("session:hold", { sessionId, held: false });
  handle.on("hold", (h) => send("session:hold", { sessionId, ...h }));
  watchLimit(sessionId, entry);
  handle.on("permission", (card) => {
    const { reqId, toolCall, options } = card;
    // the relay's own tools run without asking, as with the terminal extension (adopt_session and release_session
    // too: the app's link card is their approval); the card says itself whether it is the relay's (`relay`)
    const route = routePermission({ keeping: Boolean(entry.keeping), relayOn: Boolean(entry.relay), card });
    // in a keeper turn: refused at once, no card and no notification, and the turn is stopped
    if (route.action === "refuse") {
      handle.answerPermission(reqId, null);
      return stopKeeperTurn(sessionId, entry, entry.keeping);
    }
    keeper.activity(sessionId);
    if (!entry.replaying) tracker.permission(sessionId, cwd, toolCall); // the start point before the edit runs
    if (route.action === "approve") return handle.answerPermission(reqId, route.optionId);
    if (entry.parentSessionId) notifyIfUnfocused("A delegated session needs permission", "Open Copilot Sessions to answer.");
    send("session:permission", { sessionId, reqId, toolCall, options });
  });
  // a question of the agent (design 5.1; an SDK handle only): a card in the session's view, whose answer goes back as
  // Copilot's answer. In a keeper turn it is answered at once with fixed words, no card and no notification, and the
  // turn is stopped, as for a permission request
  handle.on("question", (card) => {
    const route = routeQuestion({ keeping: Boolean(entry.keeping) });
    if (route.action === "refuse") {
      handle.answerQuestion(card.reqId, route.answer);
      return stopKeeperTurn(sessionId, entry, entry.keeping);
    }
    keeper.activity(sessionId);
    if (entry.parentSessionId) notifyIfUnfocused("A delegated session asks a question", "Open Copilot Sessions to answer.");
    send("session:question", { sessionId, ...card });
  });
  // a question shown is no longer asked (a Stop cancelled it, Copilot ended it): its card goes
  handle.on("questionDone", ({ reqId, reason }) => send("session:questionDone", { sessionId, reqId, reason }));
  // a plan-mode exit request (design 5.2; an SDK handle only): a card with the plan, whose decision goes back to
  // Copilot. In a keeper turn the plan is kept at once with fixed words, no card and no notification, and the turn is
  // stopped, as for a question
  handle.on("planExit", (card) => {
    const route = routePlanExit({ keeping: Boolean(entry.keeping) });
    if (route.action === "refuse") {
      handle.answerPlanExit(card.reqId, route.answer);
      return stopKeeperTurn(sessionId, entry, entry.keeping);
    }
    keeper.activity(sessionId);
    if (entry.parentSessionId) notifyIfUnfocused("A delegated session asks to leave plan mode", "Open Copilot Sessions to answer.");
    send("session:planExit", { sessionId, ...card });
  });
  handle.on("planExitDone", ({ reqId, reason }) => send("session:planExitDone", { sessionId, reqId, reason }));
  handle.on("exit", ({ code, signal, stderr }) => {
    tracker.closed(sessionId); // every exit, also of a session the app closed
    // a session closed by the app is no longer in `open` here: only an exit while it is still open is a death
    if (open.get(sessionId)?.handle !== handle) return entry.relay?.stop();
    entry.relay?.died(); // before stop(): the broker notifies the parent of an unreported child
    entry.relay?.stop();
    open.delete(sessionId);
    keeper.closed(sessionId);
    hookReloader.closed(sessionId);
    dropReopenCards(sessionId);
    dropLinkCards(sessionId);
    heldCache.drop(sessionId);
    usage.forget(sessionId);
    pendingRequests.dropForParent(sessionId);
    send("session:exit", { sessionId, code, signal, stderr: stderr?.trim().slice(-800) });
  });
  return entry;
}

function requireDir(cwd) {
  if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`Folder does not exist: ${cwd}`);
}

function getOpen(sessionId) {
  const e = open.get(sessionId);
  if (!e) throw new Error("This session is not open.");
  return e;
}

// IPC handlers return { ok, value } / { ok:false, error } so errors reach the renderer as readable text
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: friendly(err) };
    }
  });
}

// The Copilot catalog of the New session dialog, per resolved command, kept 10 minutes (the runtime keeps none)
const CATALOG_TTL_MS = 10 * 60_000;
const catalogs = new Map(); // command -> { at, models }
async function catalogFor(command) {
  const hit = catalogs.get(command);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.models;
  const models = await runtime.withClient({ command, deadlineMs: 10_000 }, (client) => client.listModels());
  catalogs.set(command, { at: Date.now(), models });
  return models;
}

// The dialog's lists for a folder and a command: models of the command's catalog, local ones, agents of an open
// session in that folder. A failed catalog fetch leaves the local models and a warning.
handle("start:lists", async (cwd, command) => {
  const typed = normalizeCommand(typeof command === "string" ? command : "");
  if (typed.refused) throw new Error(typed.refused);
  const resolved = resolveCommand({ own: typed.command, ownSource: "session", settings: loadSettings().copilotCommand, envPath: process.env.COPILOT_PATH });
  let catalog = null;
  let warning;
  try {
    catalog = await catalogFor(resolved.command);
  } catch (err) {
    warning = `Copilot's model list could not be read: ${friendly(err)}`;
  }
  const folder = typeof cwd === "string" && cwd ? path.resolve(cwd) : null;
  const match = folder ? [...open.values()].find((e) => e.cwd && path.resolve(e.cwd) === folder) : null;
  const lists = startLists({
    catalog,
    discovery: discovery.get(),
    localEnabled: normalizeLocalModels(loadSettings().localModels).enabled,
    agentOption: (match?.configOptions ?? []).find((o) => o?.id === "agent") ?? null,
    defaultModel: null,
  });
  return warning ? { ...lists, warning } : lists;
});

handle("quota:get", async (o) => quotaView(await quota.get({ force: o?.force === true })));

const addLastActivity = createLastActivity();

/** Copilot's session list, at most 50 pages; complete is false when it stopped with pages left. Each session also
 *  has lastActivityAt: its last message or tool call (Copilot's updatedAt also moves when a session is only opened). */
async function listSessions() {
  const { sessions, complete } = await backend.listSessions({
    onPage: (list) => {
      for (const x of list) if (x.cwd) knownFolders.add(x.cwd);
    },
  });
  for (const x of sessions) if (x.cwd) knownFolders.add(x.cwd); // the SDK backend has no pages (and no onPage)
  return { sessions: await addLastActivity(sessions), complete };
}
handle("sessions:list", async () => (await listSessions()).sessions);
// the sidebar's refresh: only a complete list may prune the sub-session tree
handle("sessions:listChecked", listSessions);

/** Create a new session on its command's Copilot runtime and attach it. `link` ({ name, parentKey }) is for delegated
 *  sessions and named new ones (a name and no parent); `tier` is the context tier to start with (null: the Settings
 *  default); `own` the session's own prompt part; `command` its own Copilot command ("" = Settings), `commandSource`
 *  where it comes from ("card" for a child: its approval card); `localPin` a local model the session starts pinned to
 *  (kept in the pin store, as a pick in the header would), null for none. `retry`: the user asked for this start (a
 *  Start in the New session dialog): a failed start of the command the runtime module still holds (left by the
 *  dialog's lists fetch, start:lists) is tried again, as sessions:open does with `restart`. */
async function createSession(cwd, link = {}, deadline, tier = null, own = "", command = "", commandSource = "session", localPin = null, retry = false) {
  requireDir(cwd);
  const typed = normalizeCommand(command);
  if (typed.refused) throw new Error(typed.refused);
  command = typed.command;
  const prompt = promptFor(null, { own, isChild: Boolean(link.parentKey) });
  let relay = null; // prepared once the process has started
  const writes = hookWrites;
  const handle = await backend.createSession({
    cwd,
    deadline,
    tier: tier ?? effectiveTier(null, loadSettings().contextTier),
    tierOf: sessionTier,
    name: link.name, // a delegated child is named at its create; the relay's final name follows (createChild)
    promptText: prompt,
    command: resolveCommand({ own: command, ownSource: commandSource, settings: loadSettings().copilotCommand, envPath: process.env.COPILOT_PATH }),
    relay: () => (relay = relayPrepare()).server,
    localPin,
    retry,
  });
  try {
    prompts.set(handle.sessionId, own); // throws when it can't be saved: the next start would lose it
    commands.set(handle.sessionId, command);
    if (localPin) pins.set(handle.sessionId, localPin);
    const entry = attach(handle.sessionId, handle, cwd, relay, link);
    if (hookWrites !== writes) hookReloader.due(handle.sessionId);
    // the agent may send updates (available_commands_update…) before the create answers: start() plays them
    await handle.start();
    checkAgent(handle.sessionId, entry);
    usage.refresh(handle.sessionId);
    return { sessionId: handle.sessionId, cwd, configOptions: entry.configOptions, entry };
  } catch (e) {
    dropFailedStart(handle.sessionId, handle);
    throw e;
  }
}

/** A start that failed: the session leaves `open` again and the handle is stopped. The handle's close() gives no
 *  `exit`, so this does what the exit handler (attach) does for an end the app did not ask for. Before attach() there
 *  is no relay client yet (attach starts it); an entry that already left `open` (closed during its replay, or its
 *  runtime ended) was cleaned by closeEntry or the exit handler. */
function dropFailedStart(sessionId, handle) {
  const entry = open.get(sessionId);
  if (entry?.handle === handle) {
    entry.relay?.stop();
    open.delete(sessionId);
    keeper.closed(sessionId);
    hookReloader.closed(sessionId);
    dropReopenCards(sessionId);
    dropLinkCards(sessionId);
    heldCache.drop(sessionId);
    pendingRequests.dropForParent(sessionId);
    usage.forget(sessionId);
    tracker.closed(sessionId);
  }
  stopHandle(handle);
}

/** A session of the New session dialog: `fields` { cwd, name, tier, agent, model, effort, own, command }. A name makes
 *  it named as a delegated child is: named at its create, renamed to the relay's final name (with its suffix) once it
 *  registered. Agent, model and effort are set after the start (applyStart); a local model is the session's pin
 *  instead. A failure before the session exists throws; a value the session does not offer discards it (deleted: it
 *  had no turn) and throws, so the dialog stays open with the reason. `parentSessionId`: a sub-session of that session
 *  (open or closed), started by the user without a task; the broker keeps the link, so it has to register. */
handle("sessions:new", async (fields) => {
  const f = fields && typeof fields === "object" ? fields : {};
  const text = (v) => (typeof v === "string" ? v : "");
  const own = f.own ?? "";
  if (typeof own !== "string") throw new Error("The session's prompt must be text.");
  const name = text(f.name).trim();
  const model = text(f.model);
  const effort = text(f.effort);
  const local = isLocalModelId(model) ? model : null;
  if (local && effort) throw new Error(resolveEffort([], effort).error); // a local model has no efforts
  const tier = normalizeTier(f.tier);
  const parentId = f.parentSessionId ?? null;
  if (parentId !== null && !isSessionId(parentId)) throw new Error("Not a session id.");
  const unlinkable = "The relay is switched off in this app, so the new session cannot be linked to its parent.";
  if (parentId && !relayConfig().enabled) throw new Error(unlinkable);
  const link = { ...(name ? { name } : {}), ...(parentId ? { parentKey: `cli:${parentId}` } : {}) };
  // the user's Start: a failure the dialog's lists fetch left held is tried again
  const { sessionId, cwd, entry } = await createSession(f.cwd, link, undefined, tier, own, text(f.command), "session", local, true);
  if (tier) tiers.set(sessionId, tier); // as an override, so a later reopen keeps it (as a child's)
  try {
    const applied = await applyStart(sessionId, entry, { agent: text(f.agent), model: local ? "" : model, effort }, Date.now() + CHILD_SETUP_TIMEOUT_MS);
    if (applied.error) throw new Error(applied.error);
    if (parentId && !entry.relay) throw new Error(unlinkable);
    const registered = (name || parentId) && entry.relay ? await waitRegistered(entry.relay, REGISTER_TIMEOUT_MS) : false;
    if (parentId && !registered) throw new Error("The new session was not started: it did not connect to the relay broker in time.");
    // an unregistered session keeps the name it was created with: it works on, only without the suffix
    if (name && registered) await renameToRelayName(sessionId, entry, "sessions");
  } catch (e) {
    await closeDiscarded(sessionId, entry);
    // registered with the broker meanwhile: it must not stay in the tree (best effort)
    if (entry.relay) await brokerPost("/api/links/forget", { keys: [`cli:${sessionId}`] }).then(refreshLinks, (err) => console.warn(`[links] forget: ${err.message}`));
    throw e;
  }
  return { sessionId, cwd, configOptions: viewConfig(sessionId, entry.configOptions) }; // the entry stays here: it can't cross IPC
});

// sessions being opened (id -> number of opens in flight) / deleted: a delete must not race a resume that hasn't
// registered the session in `open` yet
const opening = new Map();
// closes the window asked for while opens of the session were in flight (id -> count, dropped with the last open). An
// SDK open has no handle until Copilot answers its resume (sdk-backend.mjs, resume), so such a close finds no entry to
// end: the open that started before it drops its handle when the answer comes, instead of attaching it (where it
// would replay into the next open's view and its entry would be overwritten, its handle never closed). The drop is the
// handle's close: while the window's next open of the session holds it on the same runtime (under way or done), that
// close only gives the lease back, as a disconnect would end the next open's session too (sdk-backend.mjs, close)
const closedWhileOpening = new Map();
const deleting = new Set();
const historyBusy = new Set(); // a truncate runs: the open session cuts its own history

// replayId: the window's id for this open. Every open ends with session:replayed for it, sent the way the updates are, so
// it cannot overtake a replayed update (the invoke answer can): the window ends the replay on both, also after a
// failed load.
// restart: the user asked for this start (a Setup save or a new context window that reopens the view, the reopen of a
// dead view): a failed start of the session's command that the runtime module still holds is tried again
// (copilot-runtime.mjs acquire, `retry`; a Setup save of an open session restarts it in main, reopenInPlace)
handle("sessions:open", async (sessionId, cwd, replayId, restart = false) => {
  try {
    return await resumeSession(sessionId, cwd, { retry: restart === true });
  } finally {
    send("session:replayed", { replayId });
  }
});

/** `inPlace`: for a view the window keeps (a restart for a new setup, reopenInPlace): see openSession. `retry`:
 *  the user's restart (sessions:open `restart`, reopenInPlace): a failed start the runtime module holds is tried again. */
async function resumeSession(sessionId, cwd, { inPlace = false, retry = false } = {}) {
  if (open.has(sessionId)) {
    // after a window reload the view is new: show the reopen and link cards it had again (a live view ignores known ids)
    for (const card of reopenCards.values()) if (card.sessionId === sessionId) send("reopen:request", card);
    for (const card of linkCards.values()) if (card.sessionId === sessionId) send("link:request", card);
    for (const card of actionCards.values()) if (card.sessionId === sessionId) send("action:request", card);
    for (const m of heldCache.list(sessionId)) send("relay:message", { ...m, replayed: true });
    // a model switch question (task 4.1): the window opens a session it has no live view of, so the dialog is gone
    // with the old view; the handle's question is answered "cancel" (the model stays, the new view shows it)
    const handle = open.get(sessionId).handle;
    const asked = handle.modelQuestion;
    if (asked) handle.confirmModelSwitch(asked.id, "cancel").catch((e) => console.warn(`[sessions] the cancel of a model switch question: ${e?.message ?? e}`));
    // the MCP servers come only when they change: the new view gets the last list (design 3.7)
    const mcp = open.get(sessionId).mcp;
    if (mcp) send("session:update", { sessionId, update: mcp });
    // the hold comes only when it changes: the new view gets the line of a session still waiting for its local model
    if (handle.localHold) send("session:hold", { sessionId, held: true, ...handle.localHold });
    // the credit limit too comes only when it changes, and its card waits for an answer
    send("session:limit", { sessionId, ...open.get(sessionId).limit.view() });
    reportActivity(sessionId, open.get(sessionId));
    // and the header as it is (the options come only when they change): a held session's owner can pick another model
    return { sessionId, cwd, configOptions: viewConfig(sessionId, open.get(sessionId).configOptions), alreadyOpen: true };
  }
  refuseWhileDeleting(sessionId);
  // a truncate closed it and is rewriting events.jsonl: a resume now would load (and write) a half-done history
  if (historyBusy.has(sessionId)) throw new Error("Wait until the delete of a message has finished.");
  opening.set(sessionId, (opening.get(sessionId) ?? 0) + 1);
  try {
    return await openSession(sessionId, cwd, { inPlace, retry });
  } finally {
    const n = opening.get(sessionId) - 1;
    if (n > 0) opening.set(sessionId, n);
    else {
      opening.delete(sessionId);
      closedWhileOpening.delete(sessionId);
    }
  }
}

/** What of a replay reaches a view the window keeps: the session's state (title, options, commands, the meter's
 *  figures), none of its turns, which the view shows already (the to-do rows are turn content too). */
const STATE_ONLY = { pass: (u) => !TURN_CONTENT.has(u?.sessionUpdate) };

/** `inPlace`: the window keeps the view it has (reopenInPlace), so the replay brings it only the session's state. */
async function openSession(sessionId, cwd, { inPlace = false, retry = false } = {}) {
  requireDir(cwd);
  let relay = null; // prepared once the process has started
  const closes = closedWhileOpening.get(sessionId) ?? 0;
  const writes = hookWrites;
  const handle = await backend.openSession({ cwd, sessionId, tier: sessionTier(sessionId), tierOf: sessionTier, promptText: promptFor(sessionId), command: commandFor(sessionId), localPin: pins.get(sessionId), relay: () => (relay = relayPrepare()).server, retry });
  if ((closedWhileOpening.get(sessionId) ?? 0) !== closes) {
    stopHandle(handle); // not attached: no relay client, no entry; the next open's session stays (see closedWhileOpening)
    throw new Error("The session was closed while it was opening.");
  }
  // start() replays the history as updates before it resolves
  const entry = attach(sessionId, handle, cwd, relay);
  if (hookWrites !== writes) hookReloader.due(sessionId);
  entry.replaying = true; // until the load settles, also when it fails (see attach: the changes tracker)
  entry.replayFilter = inPlace ? STATE_ONLY : createReplayFilter(); // one per replay, used only while it runs
  try {
    const res = await handle.start().finally(() => (entry.replaying = false));
    if (open.get(sessionId) === entry) {
      usage.refresh(sessionId);
      checkAgent(sessionId, entry);
    }
    return { sessionId, cwd, configOptions: viewConfig(sessionId, res.configOptions) };
  } catch (e) {
    dropFailedStart(sessionId, handle);
    throw e;
  }
}

// ---------- images ----------

// The one table of image types the models accept: pasted images are saved in one of these formats, and
// `@path` mentions of these files are attached to prompts.
const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** "3.7 MB" / "512 KB": the one byte formatter (notes in the chat and Settings). */
const fmtBytes = (b) => (b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);

// mime → file extension for saving pasted images (derived, so the two can't drift apart)
const EXT_FOR_MIME = Object.fromEntries(Object.entries(IMAGE_TYPES).filter(([ext]) => ext !== "jpeg").map(([ext, mime]) => [mime, ext]));

// Model APIs reject images over about 5 MB *after* base64 encoding (4/3 of the file size), and an oversized
// image fails the whole turn. Files are checked against the encoded size, and the prompt has a total budget.
const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4) - 64 * 1024; // ≈3.7 MB file → <5 MB base64
const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024; // all images of one prompt together
const MAX_IMAGE_SIDE = 2048; // pasted images larger than the byte limit are scaled down to this

// Pasted images are saved in the system temp folder (Copilot CLI may read it without asking) and an @path mention
// is put into the prompt. The folder is created once with mkdtemp: a random name, created atomically with mode 0700,
// so on a shared /tmp nobody can create or replace it beforehand. Its path is remembered in the settings; if the
// system cleans its temp folder, a new one is created on the next paste.
let pasteDirCache = null;
let pasteDirPending = null;

/** A real (non-symlink) folder owned by this user; with `private`, also not accessible to others (mode 0700). */
async function ownDir(dir, { private: priv = false } = {}) {
  try {
    const st = await lstat(dir);
    if (!st.isDirectory()) return false; // lstat: a symlink is never a directory here
    if (process.platform === "win32") return true;
    return st.uid === process.getuid() && (!priv || (st.mode & 0o077) === 0);
  } catch {
    return false;
  }
}
const isPrivateDir = (dir) => ownDir(dir, { private: true });

/** The paste folder, created if needed. Concurrent pastes share one creation (one folder, one settings write). */
async function pasteDir() {
  if (pasteDirCache && (await isPrivateDir(pasteDirCache))) return pasteDirCache;
  pasteDirPending ??= (async () => {
    const saved = loadSettings().pasteDir;
    if (saved && (await isPrivateDir(saved))) return (pasteDirCache = saved);
    const dir = await mkdtemp(path.join(os.tmpdir(), "copilot-sessions-"));
    // re-read right before writing, so a Settings change (or another app window's folder) saved in the meantime is
    // kept. Replaced folders are remembered (images left in them are still listed); folders that are gone are dropped.
    const fresh = loadSettings();
    const previous = [...new Set([...(fresh.previousPasteDirs ?? []), saved, fresh.pasteDir])].filter((d) => d && d !== dir && existsSync(d));
    try {
      saveSettings({ ...fresh, pasteDir: dir, previousPasteDirs: previous });
    } catch (e) {
      await rm(dir, { recursive: true, force: true }); // not recorded anywhere: don't leave it behind
      throw e;
    }
    return (pasteDirCache = dir);
  })().finally(() => (pasteDirPending = null));
  return pasteDirPending;
}

// v0.1.1 used a fixed name; images left there are still counted and deleted
const LEGACY_PASTE_DIRS = [
  path.join(os.tmpdir(), process.platform === "win32" || process.platform === "darwin" ? "copilot-sessions" : `copilot-sessions-${process.getuid()}`, "pastes"),
];

/** The current paste folder if it exists (without creating one), or null. */
const currentPasteDir = async () => (await pasteFolders()).current;

/** The current paste folder (or null) and the older ones that may still hold images: replaced folders, the saved
 *  one when it is no longer private (it is replaced on the next paste), and the v0.1.1 fixed-name folder. */
async function pasteFolders() {
  const settings = loadSettings();
  const saved = pasteDirCache ?? settings.pasteDir;
  const current = saved && (await isPrivateDir(saved)) ? saved : null;
  const older = [...new Set([settings.pasteDir, ...(settings.previousPasteDirs ?? []), ...LEGACY_PASTE_DIRS])].filter((d) => d && d !== current);
  return { current, older };
}

/** Paths of the pasted images (the same set is counted in Settings and deleted by "Delete pasted images").
 *  Older folders that aren't ours are skipped, never followed. */
async function listPastes() {
  const { current, older } = await pasteFolders();
  const files = [];
  for (const dir of [current, ...older]) {
    if (!dir) continue;
    // older folders: only if they are still ours (owner checked, never following a symlink); a mode change by the
    // user doesn't hide them, someone else's folder is never touched
    if (dir !== current && !(await isOwnPasteDir(dir))) continue;
    for (const f of await readdir(dir).catch(() => [])) if (f.startsWith("paste-")) files.push(path.join(dir, f));
  }
  return { current, older, files };
}

/** An older paste folder we may list and empty: ours, and inside a parent that is ours or a sticky temp folder. */
async function isOwnPasteDir(dir) {
  if (!(await ownDir(dir))) return false;
  if (process.platform === "win32") return true;
  const parent = await lstat(path.dirname(dir)).catch(() => null);
  // a sticky folder protects our entries only if root owns it (like /tmp); otherwise its owner could swap them
  return Boolean(parent?.isDirectory() && (parent.uid === process.getuid() || (parent.mode & 0o1000 && parent.uid === 0)));
}

// `@path` / `@"path with spaces"` mentions. The terminal UI expands them itself; a prompt sent from here is only
// text, so images are attached here as image blocks (attachments of the send: sdk-options.mjs sendOptions). Other files stay as text: the agent reads them with its tools.
const MENTION_RE = /(?:^|\s)@(?:"([^"]+)"|(\S+))/g;

// Open flags: non-blocking, so a FIFO swapped in for the image can't hang the prompt.
const OPEN_FLAGS = process.platform === "win32" ? "r" : fsConstants.O_RDONLY | fsConstants.O_NONBLOCK;

/**
 * Read one mentioned image, all checks on what is actually read:
 * stat the path first (devices, FIFOs and folders are never opened), open it, check the opened handle again,
 * read at most `limit` bytes into a buffer sized to the file, and take the type from those bytes.
 * Returns { block, bytes } or { problem }.
 */
async function readImage(file, limit) {
  let fh;
  try {
    // like links: never touch a network path, also not through a symlink/junction (on Windows that alone sends the
    // user's NTLM hash to the server). localRealpath reads every link without following it into the network.
    if (isRemote(file)) return { problem: "is on a network path" };
    const real = await localRealpath(file);
    if (!real) return { problem: "was not found" };
    if (!(await stat(real)).isFile()) return { problem: "is not a file" };
    fh = await openFile(real, OPEN_FLAGS);
    const st = await fh.stat();
    if (!st.isFile()) return { problem: "is not a file" };
    if (st.size > limit) return { problem: null, tooBig: st.size };
    const buf = Buffer.allocUnsafe(st.size + 1); // +1: notices a file that grew since stat
    let len = 0;
    for (let n; len < buf.length && (n = (await fh.read(buf, len, buf.length - len, len)).bytesRead) > 0; ) len += n;
    if (len > limit || len > st.size) return { problem: "changed while being read" };
    const data = buf.subarray(0, len);
    // the type comes from the bytes that are sent: a ".png" that is really a JPEG would fail the whole turn
    const mimeType = sniffImage(data);
    if (!mimeType) return { problem: "is not a PNG, JPEG, GIF or WebP image" };
    return { bytes: len, block: { type: "image", mimeType, data: data.toString("base64"), uri: pathToFileURL(file).href } };
  } catch (e) {
    if (/^Network paths/.test(e.message)) return { problem: "leads to a network path through a link" };
    return { problem: e.code === "ENOENT" || e.code === "ENOTDIR" ? "was not found" : `could not be read (${e.code ?? e.message})` };
  } finally {
    await fh?.close().catch(() => {}); // a failing close must not fail the whole prompt
  }
}

/** Image type from the first bytes of the file (PNG, JPEG, GIF, WebP), or null. */
function sniffImage(buf) {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("latin1", 0, 6))) return "image/gif";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** Build the prompt's blocks (the text, then the images). Returns the blocks plus notes about mentioned images that could not be attached. */
async function promptBlocks(text, cwd, { attachImages, imagesSupported }) {
  const blocks = [{ type: "text", text }];
  const notes = [];
  if (!attachImages) return { blocks, notes };
  const files = new Set();
  for (const m of text.matchAll(MENTION_RE)) {
    const raw = m[1] ?? m[2].replace(/[.,;:!?)]+$/, "");
    if (!IMAGE_TYPES[path.extname(raw).slice(1).toLowerCase()]) continue;
    // network paths are refused before resolving (on Linux path.resolve turns "//server/x" into "/server/x")
    if (isRemote(raw)) {
      notes.push(`${raw} is on a network path, so it was not attached.`);
      continue;
    }
    files.add(path.resolve(cwd, expandHome(raw)));
  }
  if (files.size && !imagesSupported) {
    notes.push("The model of this session does not take images; image mentions were sent as text only.");
    return { blocks, notes };
  }
  // one file after another, so the total limit is enforced against what was actually read
  let total = 0;
  for (const file of files) {
    const name = path.basename(file);
    const room = Math.min(MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES - total);
    const r = await readImage(file, Math.max(room, 0)); // still checked when the total is used up: a typo is reported as such
    // "not found" shows the resolved path (it may have been resolved against an unexpected folder)
    if (r.problem) notes.push(`${r.problem === "was not found" ? file : name} ${r.problem}, so it was not attached.`);
    else if (r.tooBig && r.tooBig > MAX_IMAGE_BYTES)
      notes.push(`${name} (${fmtBytes(r.tooBig)}) is over the ${fmtBytes(MAX_IMAGE_BYTES)} image limit and was not attached.`);
    else if (r.tooBig) notes.push(`${name} was not attached: the images of one prompt are limited to ${fmtBytes(MAX_TOTAL_IMAGE_BYTES)} together.`);
    else {
      total += r.bytes;
      blocks.push(r.block);
    }
  }
  return { blocks, notes };
}

handle("sessions:prompt", async (sessionId, text, source = "relay", meta = null, options = null) => {
  // source: "app"   – typed in this app: re-opens the relay budget and attaches mentioned images
  //         "human" – typed by a person in the relay web GUI: re-opens the budget only
  //         "relay" – sent by another session: neither
  // meta: { seq, first, origin } when the prompt belongs to a chain of the reply fallback (see chainPrompt)
  // options: { steer: true } for a message the owner typed during a turn of the window with the Settings option
  // "send messages during a turn to Copilot at once" on (design 4.2, task 4.7); the window decides when to ask
  // Answers the handle's "end_turn" or "cancelled", or "unread": cancelled, and Copilot never took the message (a Stop
  // took it out of Copilot's queue, or it never went out): the window takes its bubble out of the turn count
  // Images are only ever attached for "app": the broker can't prove who is behind a relay message, and reading
  // local files must never be triggered from outside this window.
  const asked = open.get(sessionId);
  const stops = asked?.stops;
  await keeper.whenIdle(sessionId); // a running ping or compaction finishes first (Goal 10 of the cache keeper)
  keeper.activity(sessionId); // a prompt of any source ends the keeper's pause
  const entry = getOpen(sessionId);
  const { handle: session, relay, cwd } = entry;
  if (source === "app" || source === "human") relay?.human();
  // `/<name> [input]` with a name of the session's command list, typed by the owner: Copilot's command, not prompt
  // text (design 4.3). A relay message or the keeper never runs one (O3). A command takes no images (commands.invoke
  // has no attachments).
  const cmd = commandCall({ source, text, names: entry.commandNames });
  const { blocks, notes } = cmd
    ? { blocks: [], notes: [] }
    : await promptBlocks(text, cwd, {
        attachImages: source === "app",
        imagesSupported: session.capabilities.images,
      });
  for (const note of notes) send("session:notice", { sessionId, text: note });
  // Copilot's own queue (steering): only for text the owner typed here, never a command
  const steer = options?.steer === true && source === "app" && !cmd;
  // the checkpoint before the turn, read before the request: a short turn can write its own before a later read.
  // Not when the keeper can't act here: without a baseline the turn's end takes the first checkpoint it finds.
  if (keeperOn(sessionId)) await keeper.turnStarted(sessionId);
  // changed hooks are read before the turn; last, as a save during the waits above starts a reload too. A message for
  // the running turn is not held
  if (!(steer && turnRunning(entry))) await hookReloader.settled(sessionId);
  const chainN = chainPrompt(entry, meta);
  // a Stop during the waits found no prompt to cancel: this one does not go out, and its chain ends as a stopped one
  if (entry === asked && entry.stops !== stops) {
    if (chainN) entry.chain.stopped("cancelled", chainN);
    return "unread";
  }
  entry.afterKeeper = false; // a turn of the window or the relay: the keeper follows the turns after it again
  // fork/truncate refuse while a turn is running: the agent is still writing the history
  if (beginPrompt(entry)) reportActivity(sessionId, entry);
  try {
    let unread = false;
    const onUnread = () => {
      unread = true;
    };
    const stop = cmd ? await session.command(cmd.name, cmd.input) : await session.prompt(blocks, { steer, onUnread });
    if (chainN) entry.chain.stopped(stop, chainN);
    return unread ? "unread" : stop;
  } catch (e) {
    if (chainN) entry.chain.stopped("failed", chainN);
    throw e;
  } finally {
    if (endPrompt(entry)) {
      reportActivity(sessionId, entry);
      // not after a close/truncate mid-turn. Every end (done, cancelled, failed) starts the keeper's pause.
      if (open.get(sessionId) === entry) {
        usage.refresh(sessionId);
        keeper.turnEnded(sessionId);
      }
    }
  }
});

// Count of user messages Copilot recorded in events.jsonl (0 before the first turn).
handle("sessions:userMessages", async (sessionId) => countUserMessages(sessionId));

// Times of the recorded messages, for the chat's message times after a replay (never fails: no history, no times).
handle("sessions:messageTimes", async (sessionId) => messageTimes(sessionId));

// Message search across sessions; the scan runs in a worker thread (a newer query cancels the older one).
const contentSearch = createContentSearch();
handle("sessions:search", async (query, ids) => {
  if (typeof query !== "string" || !Array.isArray(ids)) throw new Error("Bad search request");
  return contentSearch.search(query, ids.filter((id) => typeof id === "string"));
});

// Copilot's own /rename command: it runs no model turn and isn't stored in the history, so turn numbers
// used by fork/delete stay right. Copilot saves the name in workspace.yaml (user_named: true).
handle("sessions:rename", async (sessionId, name) => {
  await keeper.whenIdle(sessionId);
  const entry = getOpen(sessionId);
  if (turnRunning(entry)) throw new Error(busyText(entry));
  name = String(name ?? "").replace(/\s+/g, " ").trim();
  if (!name) throw new Error("The name can't be empty.");
  if (name.length > 200) throw new Error("The name is too long (200 characters at most).");
  return slashRename(sessionId, entry, name); // the name as set: the SDK handle cuts it to 100 characters
});

// For the cache keeper /rename is no turn (no model request, no checkpoint): its pause goes on, re-planned once the
// session is free again (a timer that fired meanwhile found it busy).
async function slashRename(sessionId, entry, name) {
  await keeper.whenIdle(sessionId);
  if (beginPrompt(entry)) reportActivity(sessionId, entry);
  try {
    // the name as set comes back (the SDK handle cuts a long one)
    const set = await entry.handle.rename(name);
    return typeof set === "string" && set ? set : name;
  } finally {
    if (endPrompt(entry)) {
      reportActivity(sessionId, entry);
      if (open.get(sessionId) === entry) keeper.replan(sessionId);
    }
  }
}

/** Stop the session's turn: pending permission questions are answered as cancelled, then the turn is cancelled. The
 *  SDK handle's cancel() is a promise that never rejects (its queue.clear and abort). */
function cancelTurn(sessionId, e) {
  return e.handle.cancel();
}

handle("sessions:cancel", async (sessionId) => {
  cancelTurn(sessionId, getOpen(sessionId)); // answered at once, as before: the window does not wait for the cancel
  getOpen(sessionId).stops += 1; // for a prompt that has not gone out yet
});

/** Close an open session; returns its handle (undefined if it wasn't open). */
async function closeEntry(sessionId) {
  const e = open.get(sessionId);
  if (!e) return;
  // removed from `open` first, so the handle's exit handler stays silent (no session:exit)
  open.delete(sessionId);
  keeper.closed(sessionId); // no timer, no state; a running ping's or compaction's result is dropped
  hookReloader.closed(sessionId);
  usage.forget(sessionId);
  pendingRequests.dropForParent(sessionId);
  dropReopenCards(sessionId);
  dropLinkCards(sessionId);
  heldCache.drop(sessionId);
  e.relay?.stop();
  tracker.closed(sessionId); // an SDK handle sends no exit for a close the app asked for
  await e.handle.close();
  return e.handle;
}

handle("sessions:close", async (sessionId) => {
  if (opening.has(sessionId)) closedWhileOpening.set(sessionId, (closedWhileOpening.get(sessionId) ?? 0) + 1);
  const e = open.get(sessionId);
  if (e?.keeping) cancelTurn(sessionId, e); // a ping or compaction is cancelled, as delete cancels a turn
  await closeEntry(sessionId);
});

// ---------- delegated sessions ----------

const REGISTER_TIMEOUT_MS = 10_000;
const RENAME_TIMEOUT_MS = 10_000;

/** Tell the requesting session what became of its request. A parent that has closed meanwhile is skipped. */
function tellParent(req, kind, text, name = req.name) {
  open.get(req.parentSessionId)?.relay?.outcome({ requestId: req.requestId, kind, name, text });
}

const isDirectory = (p) => {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** An existing folder, asked without blocking the main process (a slow mount must not freeze it). */
const isDirectoryAsync = async (p) => {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
};

/** The live value of one of a session's config options (e.g. its reasoning effort), "" when it has none. */
const parentOptionValue = (options, id) => (options ?? []).find((o) => o?.id === id)?.currentValue ?? "";

async function sessionRequested(parentSessionId, request) {
  const parent = open.get(parentSessionId);
  const id = request?.requestId;
  if (!parent) return console.warn(`[delegation] session_request ${id} dropped: session ${parentSessionId} is not open`);
  console.info(`[delegation] session_request ${id} from ${parentSessionId}`);
  const req = { ...request, parentSessionId };
  pendingRequests.add(req); // before the folder check: a close or a reload meanwhile drops it as any other request
  notifyIfUnfocused("A session asks to start a new session", req.name);
  // the folder is model-written: looked at only as far as the automatic-check rule allows (never a network location)
  const folder = await folderState(req.folder, { allow: allowAutomatic, isDir: isDirectoryAsync });
  // the parent closed (or was reopened) or the window reloaded meanwhile: the request is gone, so is its card
  if (open.get(parentSessionId) !== parent || !pendingRequests.has(req.requestId))
    return console.info(`[delegation] session_request ${id} dropped: its session closed or the window reloaded during the folder check`);
  // the parent's own command, for the card's command field: from the store, never from the request
  const storedCommand = commands.get(parentSessionId) ?? "";
  const start = cardStart(
    req,
    { cwd: parent.cwd, tier: sessionTier(parentSessionId), storedCommand, command: shellLine(commandFor(parentSessionId).command, []), configOptions: parent.configOptions, name: parent.relay?.name },
    { folderState: folder, efforts: typeof parent.handle?.modelEfforts === "function" ? parent.handle.modelEfforts() : {}, parentEffort: parentOptionValue(parent.configOptions, "reasoning_effort") },
  );
  // a local helper that is not available now: the parent hears why and does the work itself, no card
  if (start.refused) {
    pendingRequests.take(req.requestId);
    tellParent(req, "rejected", start.refused);
    return console.info(`[delegation] session_request ${id} refused: its local model is not available`);
  }
  // the card reads only `start` for the child's values: the request's own fields (model-written) are not sent raw
  if (send("delegation:request", { requestId: req.requestId, parentSessionId, name: req.name, task: req.task, start }))
    console.info(`[delegation] session_request ${id}: card sent to the window`);
  else console.warn(`[delegation] session_request ${id}: no window, the card was not sent`);
}

/** The broker asks the user (through the sender's view) to reopen a closed relative that a message is waiting for. */
function reopenRequested(sessionId, { requestId, targetKey, targetName, fromName, previews }) {
  if (!reopenCards.has(requestId)) notifyIfUnfocused("A session wants to reopen another one", fromName);
  const card = { sessionId, requestId, targetSessionId: String(targetKey ?? "").replace(/^cli:/, ""), targetName, fromName, previews };
  reopenCards.set(requestId, card); // a re-ask (another queued message) replaces it with the longer preview list
  send("reopen:request", card);
}

/** The session's relay connection is gone: the broker asks again when it registers anew. */
function dropReopenCards(sessionId) {
  for (const [id, card] of reopenCards) if (card.sessionId === sessionId) reopenCards.delete(id);
  keeper.replan(sessionId); // an open card kept the keeper from acting (a closed session has no keeper state left)
}

// reachable only from the window, like delegation:answer. `reason` "missing": the target no longer exists.
handle("reopen:answer", async (sessionId, requestId, approved, reason) => {
  const relay = open.get(sessionId)?.relay;
  if (!relay) throw new Error("The session that asked is no longer connected to copilot-relay.");
  // false: the broker has no such pending request (answered elsewhere, or its target was forgotten)
  try {
    await relay.answerReopen(String(requestId), approved === true, reason == null ? undefined : String(reason));
  } catch (e) {
    if (e.status !== 404) throw e; // not answered: the card stays answerable
    reopenCards.delete(requestId);
    keeper.activity(sessionId); // the user answered the card: they are here, the pause restarts with the next turn
    return false;
  }
  reopenCards.delete(requestId);
  keeper.activity(sessionId);
  return true;
});

/** The broker asks the user (through the parent's view) to approve adopt_session or release_session. */
function linkRequested(sessionId, req) {
  if (!linkCards.has(req.requestId)) notifyIfUnfocused("A session asks to change a session link", req.parentName);
  const card = linkCardOf(sessionId, req);
  linkCards.set(card.requestId, card); // a repeated request comes with the same id
  send("link:request", card);
}

/** The session's relay connection is gone: the broker asks again when it registers anew. */
function dropLinkCards(sessionId) {
  for (const [id, card] of linkCards) if (card.sessionId === sessionId) linkCards.delete(id);
  for (const [id, card] of actionCards) if (card.sessionId === sessionId) actionCards.delete(id);
  keeper.replan(sessionId);
}

// reachable only from the window, like reopen:answer. Resolves { result, text } (linked, released, rejected, refused).
handle("link:answer", async (sessionId, requestId, approved) => {
  const relay = open.get(sessionId)?.relay;
  if (!relay) throw new Error("The session that asked is no longer connected to copilot-relay.");
  let answer;
  // false: the broker has no such pending request (answered elsewhere, broker restarted, or a session left)
  try {
    answer = await relay.answerLink(String(requestId), approved === true);
  } catch (e) {
    if (e.status !== 404) throw e; // not answered: the card stays answerable
    linkCards.delete(requestId);
    keeper.activity(sessionId); // the user answered the card: they are here, the pause restarts with the next turn
    return false;
  }
  linkCards.delete(requestId);
  keeper.activity(sessionId);
  return answer;
});

/** The broker asks the user (through the view of the session that asked) to approve closing, pinning or deleting a session. */
function actionRequested(sessionId, req) {
  const repeat = actionCards.has(req.requestId);
  if (!repeat) notifyIfUnfocused("A session asks to change a session", req.callerName);
  const card = actionCardOf(sessionId, req);
  actionCards.set(card.requestId, card); // a repeated request comes with the same id: it replaces the card, the window is not told twice
  if (!repeat) send("action:request", card);
}

/** Text for the input field of a session. Only a session open here has one: for any other the text is dropped. */
function insertInput({ targetKey, text }) {
  const targetSessionId = String(targetKey ?? "").replace(/^cli:/, "");
  if (!open.has(targetSessionId)) return console.info(`[actions] input for ${targetSessionId}: that session is not open here, text dropped`);
  send("input:insert", { sessionId: targetSessionId, text });
}

/** The relay client of the session that asked; a card of a session whose connection is gone cannot be answered. */
function actionRelay(sessionId) {
  const relay = open.get(sessionId)?.relay;
  if (!relay) throw new Error("The session that asked is no longer connected to copilot-relay.");
  return relay;
}

// reachable only from the window, like link:answer. Resolves { result, text } (go, rejected, refused), or false when
// the broker has no such pending request.
handle("action:answer", async (sessionId, requestId, approved) => {
  const relay = actionRelay(sessionId);
  try {
    const answer = await relay.answerAction(String(requestId), approved === true);
    actionCards.delete(requestId);
    keeper.activity(sessionId);
    return answer;
  } catch (e) {
    if (e.status !== 404) throw e; // not answered: the card stays answerable
    actionCards.delete(requestId);
    keeper.activity(sessionId);
    return false;
  }
});

// the window did what the user approved, or settled a request without a card (already pinned): the broker tells the
// session that asked. false: the broker dropped the request.
handle("action:done", async (sessionId, requestId, ok, text) => {
  actionCards.delete(requestId); // a request settled without a card has no answer that would forget it
  keeper.activity(sessionId);
  return actionRelay(sessionId).actionDone(String(requestId), ok === true, String(text));
});

/** Resolves true once the relay client has registered, false after `ms`. */
function waitRegistered(client, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    client.registered.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Set a config option (a model, an agent): Copilot may reset its own context option in the answer, and the stored
 *  override follows that (the handle's `tier` event, followNativeTier). Not for the live context switch: it stores
 *  its own. `opts` go to the handle: { confirm: true } when the window can show a model switch's question (task 4.1);
 *  the other callers pass none. */
async function setConfigFollowing(sessionId, entry, configId, value, opts = undefined) {
  // the reply fallback: Copilot writes the agent's subagent.selected a moment later; fallback:note and the relay
  // state wait for it. agentSetAt is set before the set: the handle's config_option_update (checkAgent) arrives
  // before the set resolves, and its tracking must already see it.
  const prevSetAt = entry.agentSetAt;
  let mine = null;
  if (configId === "agent") entry.agentSetAt = mine = { value, at: Date.now() };
  try {
    const updated = await entry.handle.setConfigOption(configId, value, opts);
    // the wait for subagent.selected counts from when Copilot answered, not from the start of the RPC
    if (mine && entry.agentSetAt === mine) entry.agentSetAt = { value, at: Date.now() };
    return updated;
  } catch (e) {
    if (mine && entry.agentSetAt === mine) entry.agentSetAt = prevSetAt; // the set failed: nothing was selected
    throw e;
  }
}

const DISCARD_DELETE_WAIT_MS = 10_000;

/** The delete of a delegated child that createChild discards before its task prompt (design 4.6), on the child's own
 *  command's runtime as sessions:delete does. Bounded: a delete that fails or
 *  does not answer is logged, never thrown. Main's own rows of the child stay, as at any close. */
async function deleteDiscarded(sessionId) {
  const deleting = Promise.resolve()
    .then(() => backend.delete(sessionId, { command: commandFor(sessionId) }))
    .then(
      () => true,
      (e) => {
        console.warn(`[delegation] could not delete the discarded session ${sessionId}: ${e?.message ?? e}`);
        return true;
      },
    );
  if (!(await settledOrAfter(deleting, DISCARD_DELETE_WAIT_MS))) console.warn(`[delegation] the delete of the discarded session ${sessionId} did not answer within ${DISCARD_DELETE_WAIT_MS / 1000} s`);
}

/** A new session (a child, or one of the New session dialog) that is not kept: closed, and deleted when it never had a
 *  turn. Only the entry its start made: a restart meanwhile (a new tier or command) closed that one and opened the
 *  session again under the same id, as a resume the user may already work in; that one is closed but never deleted,
 *  nor is a session still opening. */
async function closeDiscarded(sessionId, entry) {
  const { handle } = entry;
  const own = open.get(sessionId) === entry && !opening.has(sessionId);
  const closed = await closeEntry(sessionId).then(
    () => true,
    () => false,
  );
  // a session without a turn is deleted, folder included (owner's decision of 2026-12-04, design 4.6): named at its
  // create, Copilot would keep it as an empty session it lists. One the user typed into meanwhile keeps that work
  // (hadTurn, read after the close: a send it cut off counts)
  if (own && closed && handle.hadTurn === false) await deleteDiscarded(sessionId);
}

/** The start fields after a new session's create (a child's card, the New session dialog): the agent and the model
 *  (resolveConfig), then the effort. The effort is read from the options as the model's set left them (the list is
 *  that model's), and an effort with no model to set sets one explicitly first (modelForEffort): Copilot refuses an
 *  effort while the session's live model is not known ("send a prompt first", sdk-config.mjs setCall), as on a fresh
 *  session. { error } for a value the session does not offer; a set that fails or passes `deadline` throws. */
async function applyStart(sessionId, entry, { agent, model, effort, inheritedModel }, deadline) {
  const set = (configId, value) => withDeadline(setConfigFollowing(sessionId, entry, configId, value), deadline, SETUP_TIMEOUT_TEXT);
  const config = resolveConfig(entry.configOptions, { agent, model, inheritedModel });
  if (config.error) return { error: config.error };
  for (const { configId, value } of config.sets) await set(configId, value);
  if (!effort) return {};
  if (!config.sets.some((c) => c.configId === "model")) {
    const explicit = modelForEffort(entry.configOptions, { model, inheritedModel });
    if (explicit && explicit !== findModelOption(entry.configOptions)?.currentValue) await set("model", explicit);
  }
  const chosen = resolveEffort(entry.configOptions, effort); // entry.configOptions: the handle's, refreshed by the set
  if (chosen.error) return { error: chosen.error };
  await set(chosen.set.configId, chosen.set.value);
  return {};
}

/** A named start takes the relay's final name (with its suffix) as its Copilot name too. A failed or unanswered rename
 *  only costs the title. */
function renameToRelayName(sessionId, entry, tag) {
  let timer;
  const late = new Promise((r) => (timer = setTimeout(r, RENAME_TIMEOUT_MS)));
  const renaming = slashRename(sessionId, entry, entry.relay.name).catch((e) => console.warn(`[${tag}] /rename: ${e.message}`));
  return Promise.race([renaming, late]).finally(() => clearTimeout(timer));
}

/** Create the approved child and link it to its parent. Never throws; resolves to what the card is told:
 *  { outcome: "created" } or { outcome: "failed", text, retry }. With `retry` the child's Copilot never started, the
 *  parent has been told nothing and the request stays open; every other failure ends as an outcome for the parent.
 *  `command`: what the approval card's command field held ("" for the Settings command); without one (undefined,
 *  e.g. an older window) the parent's stored command is used. `fields`: { cwd, tier, agent, model, name, effort } from
 *  the card, already normalised by `answerFields`; the child starts in that folder and tier, named after the card (its
 *  name, else the request's), and gets that agent, model and effort. */
async function createChild(req, own = "", command = undefined, fields) {
  const { parentSessionId, task } = req;
  const name = fields.name || req.name;
  const parent = open.get(parentSessionId);
  if (!parent) return { outcome: "failed", text: "The session that asked for it is no longer open.", retry: false };
  // a failure after the child's Copilot started: the child is discarded and the parent told, the request is over
  const failed = (kind, text) => {
    tellParent(req, kind, `Session "${name}" was not created: ${text}`);
    return { outcome: "failed", text, retry: false };
  };
  const deadline = Date.now() + CHILD_SETUP_TIMEOUT_MS;
  let child = null;
  let announced = false; // the renderer knows this child and has to be told when it goes away
  const discard = async () => {
    if (!child) return;
    await closeDiscarded(child.sessionId, child.entry); // a child without a turn never got its task
    if (announced) send("delegation:closed", { sessionId: child.sessionId });
    // its link was made on registration: a child that never came to be must not stay in the tree (best effort)
    await brokerPost("/api/links/forget", { keys: [`cli:${child.sessionId}`] }).then(refreshLinks, (e) => console.warn(`[links] forget: ${e.message}`));
  };
  try {
    const tier = fields.tier; // the card's context window
    try {
      child = await createSession(fields.cwd, { name, parentKey: `cli:${parentSessionId}` }, deadline, tier, own, command ?? commands.get(parentSessionId), "card");
    } catch (e) {
      // The child's Copilot did not come to be (its command, most likely): nothing was made and the parent has been
      // told nothing, so the card takes another answer (delegation:answer keeps the request). The text, which holds
      // the command, goes to the card only.
      if (open.get(parentSessionId) === parent) return { outcome: "failed", text: friendly(e), retry: true };
      // the parent was closed or restarted meanwhile and its requests went with it: there is no card to answer
      // again. A restarted parent is open again and is told, in words that do not hold the command.
      return failed("failed", "the session that asked for it was closed or restarted while its child was starting.");
    }
    const { sessionId, entry } = child;
    tiers.set(sessionId, tier); // as an override, so a later reopen keeps it
    if (!entry.relay) throw new Error("The relay is switched off in this app, so the new session cannot be linked to its parent.");

    const inheritedModel = findModelOption(parent.configOptions)?.currentValue;
    const config = await applyStart(sessionId, entry, { agent: fields.agent, model: fields.model, effort: fields.effort, inheritedModel }, deadline);
    if (config.error) {
      await discard();
      // the card's choice is not valid for this child: the request stays open for another answer (if its parent is)
      if (open.get(parentSessionId) === parent) return { outcome: "failed", text: config.error, retry: true };
      return failed("invalid", config.error);
    }

    send("delegation:created", { sessionId, cwd: child.cwd, configOptions: viewConfig(sessionId, entry.configOptions), parentSessionId, title: name });
    announced = true;

    if (!(await waitRegistered(entry.relay, REGISTER_TIMEOUT_MS))) {
      await discard();
      return failed("failed", "it did not connect to the relay broker in time.");
    }
    await entry.relay.setTask(task); // the broker keeps the task with the link (shown in the tree); false only costs that
    const finalName = entry.relay.name;
    await renameToRelayName(sessionId, entry, "delegation"); // Copilot titles a session after its first prompt unless it was named
    tellParent(req, "created", createdText({ name: finalName, childCwd: child.cwd, parentCwd: parent.cwd }), finalName);
    // parent's current name; if it closed meanwhile, the last one known (the child still runs and its report is durable)
    const parentEntry = open.get(parentSessionId) ?? parent;
    const parentName = parentEntry.relay?.name;
    const folder = parentEntry.cwd;
    send("relay:message", { sessionId, from: parentName, fromKey: `cli:${parentSessionId}`, fromCwd: folder, human: false, text: task, prompt: childPrompt({ parentName, task, folder }), wake: true });
    return { outcome: "created" };
  } catch (e) {
    await discard();
    return failed("failed", friendly(e));
  }
}

// reachable only from the window (preload): nothing the broker or a session sends can answer a request
// (so the child's command is the user's typing on the card, or the parent's stored one)
handle("delegation:answer", async (requestId, approved, own, command, fields) => {
  // taken while it is answered, so a second click cannot start a second child
  const req = pendingRequests.take(requestId);
  if (!req) return false;
  keeper.activity(req.parentSessionId); // the user answered the parent's card: they are here, the pause restarts with the next turn
  if (approved !== true) {
    tellParent(req, "rejected", `The user rejected the request to create session "${req.name}".`);
    return { outcome: "rejected" };
  }
  const reloadsBefore = windowReloads;
  const parent = open.get(req.parentSessionId);
  const card = answerFields(fields, { parentCwd: parent?.cwd, parentTier: parent ? sessionTier(req.parentSessionId) : "default" });
  const starting = { parentSessionId: req.parentSessionId, cut: false };
  answering.set(req.requestId, starting);
  let result;
  try {
    result = await createChild(req, String(own ?? ""), typeof command === "string" ? command : undefined, card);
  } finally {
    answering.delete(req.requestId);
  }
  if (!result.retry) return result;
  // a cut in place took the card away during the start (followCut): nobody can answer again, and the parent's model
  // no longer knows it asked, so the request ends without a word to it
  if (starting.cut) return { ...result, retry: false };
  // the start failed: the request is open again, for Approve or Reject
  if (windowReloads === reloadsBefore) {
    pendingRequests.add(req);
    return result;
  }
  // the window was reloaded during the start: the card is gone, so nobody could answer again. The request ends,
  // and the parent is told in words that do not hold the command.
  tellParent(req, "failed", `Session "${req.name}" was not created: its start failed and the window was reloaded meanwhile. Ask again.`);
  return { ...result, retry: false };
});

handle("relay:ack", async (sessionId, id, outcome) => {
  const how = outcome === "discarded" ? "discarded" : undefined; // absent = "taken"
  const relay = open.get(sessionId)?.relay;
  if (!relay) {
    // a dead view (the process has exited): the broker's durable item is acknowledged through its HTTP route, so a
    // discarded reply does not come back when the view is closed instead of resumed
    if (!isSessionId(sessionId)) return false;
    try {
      const answer = await brokerPost("/api/peer/ack", { key: `cli:${sessionId}`, id, ...(how ? { outcome: how } : {}) });
      if (answer?.ok !== true) return false;
    } catch {
      return false; // broker down: the renderer keeps the id in its discarded set
    }
    heldCache.ack(sessionId, id);
    return true;
  }
  await relay.ack(id, how);
  heldCache.ack(sessionId, id);
  return true;
});

const checkedSessionId = (sessionId) => {
  if (!isSessionId(sessionId)) throw new Error(`Invalid session id: ${sessionId}`);
  return sessionId;
};
// the communication log of the tree that holds this session: through the open view's client, else straight from the broker
handle("comms:get", async (sessionId) => {
  checkedSessionId(sessionId);
  try {
    const relay = open.get(sessionId)?.relay;
    return relay ? await relay.fetchComms() : await brokerGetJson(`/api/comms?${new URLSearchParams({ key: `cli:${sessionId}` })}`);
  } catch (e) {
    return e.status === 404 ? { unsupported: true } : { error: e.message }; // 404: a broker older than the app
  }
});
handle("comms:text", async (sessionId, id) => {
  checkedSessionId(sessionId);
  try {
    const relay = open.get(sessionId)?.relay;
    const text = relay ? await relay.fetchCommsText(String(id)) : (await brokerGetJson(`/api/comms/text?${new URLSearchParams({ id: String(id) })}`)).text;
    return typeof text === "string" ? { text } : { error: "not found" };
  } catch (e) {
    return { error: e.status === 404 ? "not found" : e.message };
  }
});

handle("held:get", (sessionId) => holds.get(checkedSessionId(sessionId)));
handle("held:set", (sessionId, kind, on) => {
  if (!HELD_KINDS.includes(kind)) throw new Error(`unknown held kind: ${kind}`);
  holds.set(checkedSessionId(sessionId), kind, on !== false);
});
handle("fallback:getApproval", (sessionId) => fallbackApproval(checkedSessionId(sessionId)));
handle("fallback:setApproval", (sessionId, on) => {
  fallbackSwitches.set(checkedSessionId(sessionId), on !== false);
});

// ---------- reply fallback ----------

// A session whose current agent lacks the relay tool its reply needs: main tracks the chain of prompts a relay
// message (or an owner turn of an unreported child) starts, and forwards the chain's last reply to its sender
// (see fallback.mjs and docs/superpowers/specs/2026-11-27-relay-fallback-design.md).
const parentKeyOf = (entry) => (entry.parentSessionId ? `cli:${entry.parentSessionId}` : null);

/** The relay tools of the session's current agent, read now: no cache an agent change could leave stale. */
function relayToolsOf(sessionId, entry) {
  const agent = entry.configOptions?.find((o) => o.id === "agent")?.currentValue;
  return handleRelayTools(entry, agent) ?? relayToolsFor({ agent, readEvents: () => readEvents(sessionDir(sessionId)) });
}

/** What the window was last told per session: noRelay true or false. It follows main's decision, not the file (an
 *  unwritable store must not leave a mark the window cannot clear). */
const fallbackSent = new Map();

/** Stores whether the session's agent has no relay tools and tells the window when that changed. Not for a session
 *  without the relay or an entry that was replaced. */
function recordRelayState(sessionId, entry, tools) {
  if (!entry.relay || open.get(sessionId) !== entry) return;
  const agent = entry.configOptions?.find((o) => o.id === "agent")?.currentValue ?? "";
  const off = noRelay(tools);
  const before = fallbackSent.get(sessionId) ?? Boolean(fallbackState.get(sessionId)); // what the window shows
  fallbackState.set(sessionId, { noRelay: off, agent });
  fallbackSent.set(sessionId, off);
  if (before !== off) send("fallback:state", { sessionId, noRelay: off });
}

/** Works out the tools of the entry's current agent and records them. Never throws. */
async function trackRelayState(sessionId, entry) {
  try {
    const agent = entry.configOptions?.find((o) => o.id === "agent")?.currentValue;
    if (!agent) return recordRelayState(sessionId, entry, { report_result: true, send_message: true });
    const tools = handleRelayTools(entry, agent) ?? (await relayToolsAfterSet({ agent, readEvents: () => readEvents(sessionDir(sessionId)), agentSetAt: entry.agentSetAt }));
    if (entry.fbAgent !== agent) return; // the agent changed while waiting: a newer track records
    recordRelayState(sessionId, entry, tools);
  } catch (e) {
    console.warn("[fallback] relay state of", sessionId, "not recorded:", e?.message ?? e);
  }
}

/** The one check of the two places the agent can change (an update, which also carries the app's own set, and a
 *  start): tracks the relay state when the agent differs from the last one looked at. */
function checkAgent(sessionId, entry, configOptions = entry.configOptions) {
  const a = agentChanged(entry.fbAgent, configOptions);
  if (!a.changed) return;
  entry.fbAgent = a.agent;
  void trackRelayState(sessionId, entry);
}

/** The relay tools of `agent` as the SDK handle knows them (its currentAgent: agent.select's answer, agent.getCurrent()),
 *  null when it cannot say (another agent than the one shown) and the history is read instead.
 *  Copilot stores nothing of a session before its first turn (design 4.6), so a delegated child's history has no
 *  subagent.selected when its first prompt asks for the note. */
function handleRelayTools(entry, agent) {
  if (!agent) return null;
  const current = entry.handle.currentAgent;
  return current?.name === agent ? listRelayTools(current.tools) : null;
}

/** The recipient's name for the note and the card: the sender's, else the parent's relay name, else its id. */
function recipientName(entry, origin) {
  if (origin?.kind === "relay") return origin.fromName || origin.fromKey.replace(/^cli:/, "");
  return open.get(entry.parentSessionId)?.relay?.name || entry.parentSessionId || "";
}

/** Feeds a prompt of a chain to the session's chain state: its number, or null when it is none (no meta, relay off,
 *  or a chain this entry did not start). */
function chainPrompt(entry, meta) {
  if (!entry.relay || typeof meta?.seq !== "string" || !meta.seq) return null;
  if (meta.first === true) entry.chain.start({ seq: meta.seq, origin: originOf(meta.origin), reported: Boolean(entry.reported) });
  else if (entry.chain.snapshot().seq !== meta.seq) return null;
  return entry.chain.prompt();
}

/** A forward waiting for the owner: kept per session, shown as a card in the session's view. */
function offerForward(sessionId, f, extra = {}) {
  const id = pendingForwards.add(sessionId, { ...f, ...extra });
  send("relay:fallback", { sessionId, id, toName: f.toName, kind: f.kind, text: f.text, ...extra });
}

/** Sends a forward through the broker: { result }, or { old: true } from a broker without the route. Throws when it
 *  did not arrive. */
async function sendForward(sessionId, entry, f) {
  const r = await entry.relay.fallback(f.toKey, f.text);
  if (!r.old) send("relay:fallbackSent", { sessionId, toName: f.toName, kind: f.kind, result: r.result });
  return r;
}

// The note the window appends to a chain's first prompt when the session cannot answer with the relay tool; null
// when it can (every text stays unchanged) or the relay is off.
// Right after the app set the agent, its tools are waited for briefly (relayToolsAfterSet); an SDK handle knows them
// from Copilot's answers (handleRelayTools).
handle("fallback:note", async (sessionId, origin) => {
  const entry = open.get(checkedSessionId(sessionId));
  if (!entry?.relay) return null;
  const o = originOf(origin);
  const tool = neededTool({ origin: o, parentKey: parentKeyOf(entry), reported: entry.reported });
  if (!tool) return null;
  const agent = entry.configOptions?.find((c) => c.id === "agent")?.currentValue;
  const tools = handleRelayTools(entry, agent) ?? (await relayToolsAfterSet({ agent, readEvents: () => readEvents(sessionDir(sessionId)), agentSetAt: entry.agentSetAt }));
  recordRelayState(sessionId, entry, tools);
  if (tools[tool] !== false) return null;
  return fallbackNote({ toName: recipientName(entry, o), kind: tool === "report_result" ? "report" : "message" });
});
// The window's chain ended (its last prompt returned): its last reply is forwarded when the turn-end rules say so,
// at once or after the owner's approval.
handle("fallback:chainEnded", async (sessionId, seq) => {
  const entry = open.get(checkedSessionId(sessionId));
  if (!entry?.relay || typeof seq !== "string") return;
  const snapshot = entry.chain.snapshot();
  if (snapshot.seq !== seq) return;
  entry.chain.start(); // ended: a second call for the same chain finds nothing
  // the agent is read again now: it can change between the prompt and a queued continue
  const tools = relayToolsOf(sessionId, entry);
  recordRelayState(sessionId, entry, tools);
  const forward = decideForward({ snapshot, tools, parentKey: parentKeyOf(entry), reported: snapshot.reported });
  if (!forward) return;
  const f = { ...forward, toName: recipientName(entry, snapshot.origin), text: snapshot.text.trim() };
  if (fallbackApproval(sessionId)) return offerForward(sessionId, f);
  try {
    if ((await sendForward(sessionId, entry, f)).old && open.get(sessionId) === entry) offerForward(sessionId, f, { old: true });
  } catch (e) {
    if (open.get(sessionId) === entry) offerForward(sessionId, f, { error: friendly(e) }); // not lost: Send tries again
  }
});
// Send (approved = true) or Don't send on a card. A forward an older broker refused ({ old: true }) or one that did not
// arrive (an error) stays pending; null when it was answered already. Don't send drops the forward also in a view
// whose session is no longer open (its process exited); Send needs the open session.
handle("fallback:answer", async (sessionId, id, approved) => {
  checkedSessionId(sessionId);
  if (approved !== true) return pendingForwards.take(sessionId, id) ? {} : null;
  const f = pendingForwards.claim(sessionId, id); // stays on disk until the send went through
  if (!f) return null;
  const entry = open.get(sessionId);
  if (!entry) {
    pendingForwards.release(sessionId, id); // not sent: the card stays, Send tries again once the session is open
    throw new Error("This session is not open.");
  }
  let r;
  try {
    r = await sendForward(sessionId, entry, f);
  } catch (e) {
    pendingForwards.release(sessionId, id, { old: undefined, error: friendly(e) });
    throw e;
  }
  if (r.old) {
    pendingForwards.release(sessionId, id, { old: true, error: undefined });
    return { old: true };
  }
  pendingForwards.settle(sessionId, id);
  return { result: r.result };
});
// every session's mark for the window: { [sessionId]: { noRelay, pending } }
handle("fallback:summary", () =>
  fallbackSummary({ stored: fallbackState.all(), sent: fallbackSent, counts: pendingForwards.counts(), relayOn: relayConfig().enabled }),
);
// the session's pending forwards, for its view when it opens again
handle("fallback:list", (sessionId) => {
  checkedSessionId(sessionId);
  let gone = false;
  try {
    sessionDir(sessionId);
  } catch (e) {
    // deleted outside the app: its forwards cannot be sent any more (the folder is checked once more, and the
    // session-state root must be there, so a passing lstat/realpath error or an unreachable root never drops them)
    gone = e.code === "ENOSESSION" && existsSync(sessionStateDir()) && !existsSync(path.join(sessionStateDir(), sessionId));
  }
  if (gone) {
    pendingForwards.drop(sessionId);
    return [];
  }
  return pendingForwards.list(sessionId).map(({ id, toName, kind, text, old, error }) => ({ id, toName, kind, text, ...(old ? { old } : {}), ...(error ? { error } : {}) }));
});

// the cache keeper, from the window: the queue or message box holds text, Not now, the per-session switch
handle("keeper:held", (sessionId, held) => keeper.setHeld(checkedSessionId(sessionId), held === true));
handle("keeper:notNow", (sessionId) => keeper.notNow(checkedSessionId(sessionId)));
handle("keeper:optOut", (sessionId, off) => {
  keeperOptOut.set(checkedSessionId(sessionId), off === true);
  keeper.replan(sessionId);
});
handle("keeper:get", (sessionId) => ({ optedOut: keeperOptOut.get(checkedSessionId(sessionId)), state: keeper.state(sessionId) }));

// ---------- history: fork / delete from a message ----------

const CUT_POSITIONS = ["beforeUser", "beforeReply", "afterReply"];

/** The renderer's cut target, checked before it reaches history.mjs. */
function cutTarget(target) {
  const { ordinal, text, where } = target ?? {};
  if (!Number.isInteger(ordinal) || ordinal < 1) throw new Error("Invalid message position.");
  if (typeof text !== "string") throw new Error("Invalid message text.");
  if (!CUT_POSITIONS.includes(where)) throw new Error(`Unknown cut position: ${where}`);
  return { ordinal, text, where };
}

/** Copilot is writing the session's history: a prompt of the app is in flight, or the backend says Copilot works on
 *  a turn the app did not start (the handle's `busy`). What must not happen meanwhile asks this. */
const turnRunning = (entry) => Boolean(entry?.prompting || entry?.handle?.busy);
/** The words of a refusal while turnRunning: a compaction Copilot runs for a model switch (task 4.1, also after a Stop
 *  ended the wait for it) is no turn, and says so as the handle's own refusals do. */
const busyText = (entry) => (entry?.handle?.compacting ? "Wait until Copilot finishes compacting the conversation." : "Wait until Copilot finishes this turn.");

/** Waits for a running ping or compaction of the cache keeper first: the window shows the session as idle. */
async function refuseWhilePrompting(sessionId) {
  await keeper.whenIdle(sessionId);
  const entry = open.get(sessionId);
  if (turnRunning(entry)) throw new Error(busyText(entry));
}

// how many messages a delete would remove, for the confirm dialog. `command`: the SDK backend reads a session that is
// not open on its own command's runtime, the one an open would start
handle("sessions:countFrom", async (sessionId, target) => backend.countFrom(sessionId, cutTarget(target), { command: commandFor(sessionId) }));

function refuseWhileDeleting(sessionId) {
  if (deleting.has(sessionId)) throw new Error("This session is being deleted.");
}

/** Run a truncate of `sessionId` marked in historyBusy, so a delete of the same session is refused meanwhile
 *  (a fork is a call of the runtime, which refuses a cut point a truncate or delete removed meanwhile). The keeper
 *  counts the session as busy meanwhile (keeperFacts): when it is still open afterwards (a cut that was refused), the
 *  keeper plans again, as a timer that fired meanwhile found it busy. */
async function historyOp(sessionId, fn) {
  refuseWhileDeleting(sessionId);
  // a resume in flight isn't in `open` yet: the session's history waits until it has loaded
  if (opening.has(sessionId)) throw new Error("This session is still opening. Try again when it has loaded.");
  historyBusy.add(sessionId);
  try {
    return await fn();
  } finally {
    historyBusy.delete(sessionId);
    if (open.has(sessionId)) keeper.replan(sessionId);
  }
}
// copy of the history up to the target under a new session id; the source stays as it is (open or not)
handle("sessions:fork", async (sessionId, target) => {
  target = cutTarget(target);
  await refuseWhilePrompting(sessionId);
  refuseWhileDeleting(sessionId);
  // the SDK backend's is a promise; it names the fork after the title the window shows, takes the source's folder,
  // and forks a session that is not open on its own command's runtime
  const source = open.get(sessionId);
  const res = await backend.fork(sessionId, target, { cwd: source?.cwd ?? null, name: source?.title ?? null, command: commandFor(sessionId) });
  holds.copy(sessionId, res.sessionId);
  fallbackSwitches.copy(sessionId, res.sessionId);
  fallbackState.copy(sessionId, res.sessionId);
  if (fallbackState.get(res.sessionId)?.noRelay) {
    fallbackSent.set(res.sessionId, true);
    send("fallback:state", { sessionId: res.sessionId, noRelay: true }); // the fork's sidebar mark
  }
  keeperOptOut.copy(sessionId, res.sessionId);
  tiers.copy(sessionId, res.sessionId); // a long history must not land in a smaller window
  prompts.copy(sessionId, res.sessionId);
  commands.copy(sessionId, res.sessionId);
  pins.copy(sessionId, res.sessionId); // before the fork opens: a pinned source's fork must not run on a paid model
  return res;
});

// cut the history: the open session cuts its own history and stays open, and the renderer cuts its view in place
// (`inPlace`, task 4.3); a refusal or a failure before the cut leaves it open and untouched ({ refused }, as
// sessions:delete answers), so the window keeps its view. `requests`: the delegation requests whose cards are in the
// part of the view the cut removes; a cut in place drops them
handle("sessions:truncate", async (sessionId, target, opts) => {
  target = cutTarget(target);
  const requests = Array.isArray(opts?.requests) ? opts.requests.filter((id) => typeof id === "string").slice(0, 100) : [];
  try {
    await refuseWhilePrompting(sessionId);
    return await historyOp(sessionId, async () => {
      const entry = open.get(sessionId);
      // the SDK cuts only an open session (design 7): one that is not open is refused before anything changes
      if (!entry) throw new Error("This session is not open. Open it again, then try once more.");
      return truncateOpen(sessionId, entry, target, requests);
    });
  } catch (err) {
    // a handle that is still open did not cut (a cut call that failed closes it: truncateOpen)
    const e = open.get(sessionId);
    if (e && !e.handle.exited) return { refused: friendly(err) };
    throw err;
  }
});

/** The SDK's truncate (design 7, task 4.3): the open session cuts its own history and stays open; main's state of
 *  its turns follows the cut (followCut) and the renderer cuts its view in place (`inPlace`). A cut call that failed
 *  closed the handle (the history may be cut or not): main cleans up as for any close, and the renderer reloads the
 *  view via sessions:open, which shows what is stored. A handle still open threw before it cut. */
async function truncateOpen(sessionId, entry, target, requests = []) {
  try {
    const { removedUserMessages, plan = null } = await entry.handle.truncate(target);
    pendingForwards.drop(sessionId); // a waiting forward may hold a reply the cut removed: it must not be sent
    const inPlace = open.get(sessionId) === entry && !entry.handle.exited;
    const dropped = inPlace ? followCut(sessionId, entry, requests) : [];
    return { removedUserMessages, inPlace, plan, dropped };
  } finally {
    if (open.get(sessionId) === entry && entry.handle.exited) await closeEntry(sessionId);
  }
}

/** What main keeps of an open session's turns after a cut that left it open, as a reopen would start it: the meter
 *  reads the cut history from the file again (forget drops the last turn's live figures), the keeper's minimum
 *  context waits for the next turn's figures, the keeper's pause ends until the next turn (it was planned on the cache
 *  of the history before the cut), and the reply fallback's chain is over (its reply may be gone with the cut). The
 *  delegation requests of the cut turns are dropped, as a reload dropped them: the model no longer knows it asked, and
 *  an approval would tell it the outcome of a request it forgot. Reopen and link cards stay: the broker holds those
 *  requests and asks them again at every registration, so they came back after a reload too. */
function followCut(sessionId, entry, requests = []) {
  entry.contextUsed = undefined;
  entry.chain.start();
  usage.forget(sessionId);
  usage.refresh(sessionId);
  keeper.activity(sessionId);
  // a request whose Approve is still starting the child: its card goes too, so a failed start must not open it again
  for (const id of requests) {
    const starting = answering.get(id);
    if (starting?.parentSessionId === sessionId) starting.cut = true;
  }
  // the ids really dropped: the window takes only those cards away (historyOp re-plans the keeper: an open card kept it
  // from acting)
  return pendingRequests.dropIds(sessionId, requests);
}

/** How long a delete waits for the cancel of a running turn on an SDK handle before it closes the session: longer than
 *  the handle's own wait for a send under way (5 s, design 4.2), so that its queue.clear and abort still go out. */
const DELETE_CANCEL_WAIT_MS = 10_000;

/** `promise` settled or `ms` passed, whichever is first; never rejects, and the timer keeps nothing alive. */
function settledOrAfter(promise, ms) {
  let timer;
  const after = new Promise((r) => {
    timer = setTimeout(r, ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise).catch(() => {}), after]).finally(() => clearTimeout(timer));
}

// the whole session, for good: an open one is closed first
handle("sessions:delete", async (sessionId) => {
  // refusals leave the session untouched (still open if it was): the window must not reopen it
  if (!isSessionId(sessionId)) return { refused: `Invalid session id: ${sessionId}` };
  if (opening.has(sessionId)) return { refused: "This session is still opening. Try again when it has loaded." };
  if (historyBusy.has(sessionId)) return { refused: "Wait until the delete of a message has finished." };
  if (deleting.has(sessionId)) return { refused: "This session is already being deleted." };
  // an entry that isn't a plain session dir (a file, a link) can't be deleted here: say so before closing anything
  try {
    sessionDir(sessionId);
  } catch (err) {
    if (err.code !== "ENOSESSION") return { refused: err.message };
  }
  deleting.add(sessionId);
  try {
    const e = open.get(sessionId);
    // a running turn would delay the close (also one the app did not start: an SDK handle's `busy`), and so would
    // a request, question or plan exit still waiting after its turn (a subagent's card is kept then)
    if (turnRunning(e) || waitsForUser(e?.handle)) {
      const cancelling = cancelTurn(sessionId, e);
      // a closed handle sends no queue.clear or abort (a disconnect ends the turn, design 4.6, but leaves what the
      // runtime has queued): the cancel goes out first (design 7), bounded
      await settledOrAfter(cancelling, DELETE_CANCEL_WAIT_MS);
    }
    await closeEntry(sessionId);
    // Copilot deletes it on the session's own command's runtime (the handle that named it is closed); a session it no
    // longer lists counts as deleted
    await backend.delete(sessionId, { command: commandFor(sessionId) });
    holds.delete(sessionId);
    fallbackSwitches.delete(sessionId);
    fallbackState.delete(sessionId);
    fallbackSent.delete(sessionId);
    send("fallback:state", { sessionId, noRelay: false });
    pendingForwards.drop(sessionId);
    keeperOptOut.delete(sessionId);
    tiers.delete(sessionId);
    prompts.delete(sessionId);
    commands.delete(sessionId);
    pins.delete(sessionId);
    records.forget(sessionId);
    return {};
  } finally {
    deleting.delete(sessionId);
  }
});

// the session's MCP servers connect again (design 3.7; the SDK handle's reloadMcp): not during a turn, whose tools may
// be using a connection; a running ping or compaction of the keeper finishes first (the window shows the session as
// idle). The window's list follows the update the reload's events give.
handle("sessions:mcpReload", async (sessionId) => {
  await keeper.whenIdle(sessionId);
  const entry = getOpen(sessionId);
  if (turnRunning(entry)) throw new Error(busyText(entry));
  await entry.handle.reloadMcp();
});

handle("sessions:setConfig", async (sessionId, configId, value) => {
  await keeper.whenIdle(sessionId);
  const entry = getOpen(sessionId);
  keeper.activity(sessionId); // a new model or agent has no fresh cache entry: the keeper waits for a turn
  // the window shows a model switch's question as a dialog (task 4.1): the SDK handle answers it as { configOptions,
  // confirm }, the options as they are and the question, whose answer comes as sessions:confirmModelSwitch
  const confirm = entry.handle.capabilities?.modelConfirmation === true;
  const load = windowLoad;
  const updated = await setConfigFollowing(sessionId, entry, configId, value, confirm ? { confirm: true } : undefined);
  if (updated?.confirm && load !== windowLoad) {
    // the window reloaded while the switch was on its way: no dialog answers the question (the new page's open may
    // have come before it was asked, so resumeSession found none to cancel), so it is answered "cancel" here
    const res = await entry.handle.confirmModelSwitch(updated.confirm.id, "cancel").catch((e) => {
      console.warn(`[sessions] the cancel of a model switch question after a reload: ${e?.message ?? e}`);
      return null;
    });
    return viewSet(sessionId, res?.configOptions ?? updated.configOptions);
  }
  return updated && viewSet(sessionId, updated);
});

// The window's answer to a model switch's question (task 4.1, design 4.5): "compact", "long_context" or "cancel".
// The answer as the handle gives it (confirmModelSwitch), its options through viewConfig; null when the question is
// not open (any more). A keeper turn never switches models: no keeper path. The
// compaction is a model call that takes a while: counted as a prompt, as the keeper's own compaction is, so the window
// and main's refusals see the session busy (a cut, a rename); a Stop ends the wait for it (the handle's cancel). The
// long context window is stored for the session while it is asked for, and stays only when it applied
// (longContextSwitch), so the Context select follows it.
handle("sessions:confirmModelSwitch", async (sessionId, confirmId, decision) => {
  await keeper.whenIdle(sessionId);
  const entry = getOpen(sessionId);
  keeper.activity(sessionId); // a new model has no fresh cache entry: the keeper waits for a turn
  const ask = (answer) => entry.handle.confirmModelSwitch(String(confirmId), answer);
  if (decision === "long_context") {
    historyBusy.add(sessionId); // as a live tier switch: a delete or a restart is refused meanwhile
    try {
      return viewSet(sessionId, await longContextSwitch({ sessionId, tiers, run: () => ask(decision), cancel: () => ask("cancel") }));
    } finally {
      historyBusy.delete(sessionId);
    }
  }
  if (decision !== "compact") return viewSet(sessionId, await ask(decision));
  if (beginPrompt(entry)) reportActivity(sessionId, entry);
  try {
    return viewSet(sessionId, await ask(decision));
  } finally {
    if (endPrompt(entry)) {
      reportActivity(sessionId, entry);
      if (open.get(sessionId) === entry) {
        usage.refresh(sessionId); // the conversation is smaller now: the meter reads it again
        keeper.replan(sessionId);
      }
    }
  }
});

// a new context window: live when the open session's handle can switch it ({ configOptions }: no restart). An SDK
// handle always can (design 4.5: a model switch, or the session's options before its first turn). Otherwise (a
// session that is not open) the new tier is stored and the renderer opens the session (sessions:open starts Copilot
// with the new tier and replays the history). Refusals come back as { refused } with the session untouched: the
// window must not close and reopen it (a delegated child may still be set up).
handle("sessions:setContextTier", async (sessionId, value) => {
  if (!isSessionId(sessionId)) return { refused: `Invalid session id: ${sessionId}` };
  await keeper.whenIdle(sessionId);
  const res = await switchTier({ sessionId, value, tiers, ...restartGuards(sessionId), live: liveTierSwitch(sessionId, value) });
  // a refusal carries the open session's options as they are now: an update during a failed live set may have shown
  // the new tier already
  const entry = open.get(sessionId);
  return res.refused && entry?.configOptions.length ? { ...res, configOptions: viewConfig(sessionId, entry.configOptions) } : res;
});

/** Copilot changed its own context option by itself (a model change, a late answer): the stored override follows the
 *  tier it runs now, so the select and the next start match it. The handle tells only a change of a value Copilot
 *  already had (an option that first shows up, a model with a long-context tier, leaves the stored choice alone);
 *  a tier that is the session's effective one already is not stored. */
function followNativeTier(sessionId, now) {
  if (!now || now === sessionTier(sessionId)) return;
  try {
    tiers.set(sessionId, now);
  } catch (e) {
    console.error(`[context] could not store the context window of ${sessionId}: ${e.message}`);
  }
}

const LIVE_TIER_LOST = "Copilot cannot switch the context window of this session right now. Try again.";

/** How the open session switches to the tier `value` stands for without a restart, or null: when its handle can
 *  (capabilities.liveContextTier: an SDK handle always can, task 4.2). */
function liveTierSwitch(sessionId, value) {
  const entry = open.get(sessionId);
  const tier = effectiveTier(value, loadSettings().contextTier);
  const live = entry && entry.handle.capabilities.liveContextTier;
  if (!live) return null;
  return async () => {
    keeper.activity(sessionId); // another context window has no fresh cache entry: the keeper waits for a turn
    historyBusy.add(sessionId); // as a restart: a delete or another restart is refused meanwhile
    try {
      const res = await entry.handle.setContextTier(tier);
      if (res.refused) throw new Error(res.refused);
      // an answer without the options: nothing changed, and the stored tier goes back
      if (!Array.isArray(res.configOptions)) throw new Error(LIVE_TIER_LOST);
      return viewConfig(sessionId, res.configOptions);
    } finally {
      historyBusy.delete(sessionId);
    }
  };
}

/** What sessions:setContextTier and sessions:setPrompt share: the refusals that leave the session untouched, and the
 *  close (marked as a history op while it runs, so a delete or another restart is refused meanwhile). */
function restartGuards(sessionId) {
  const refusal = () => {
    const entry = open.get(sessionId);
    if (turnRunning(entry)) return busyText(entry);
    if (deleting.has(sessionId)) return "This session is being deleted.";
    if (opening.has(sessionId)) return "This session is still opening. Try again when it has loaded.";
    if (historyBusy.has(sessionId)) return "Wait until the delete of a message has finished.";
    return null;
  };
  const close = async () => {
    keeper.activity(sessionId); // a new context window or prompt (the close below also ends the keeper's state)
    historyBusy.add(sessionId);
    try {
      await closeEntry(sessionId);
    } finally {
      historyBusy.delete(sessionId);
    }
  };
  return { refusal, close };
}

// the parts of a session's prompt, for its editor
handle("sessions:getPrompt", async (sessionId) => {
  if (!isSessionId(sessionId)) throw new Error(`Invalid session id: ${sessionId}`);
  const s = loadSettings();
  return { own: prompts.get(sessionId), command: commands.get(sessionId), settingsCommand: settingsCommand().command, defaultPart: defaultPartOf(s), childPart: effectiveChildPart(s.promptChild), isChild: childLinkOf(sessionId) !== null };
});

// a new own part or command restarts the session's Copilot, as a new context window does; the same values change
// nothing (design 4.5). A new prompt alone goes to the open session live (the handle's setPrompt); when that fails,
// the session restarts. An open session restarts here and the window keeps its view: { moved, configOptions }, or
// { closed } when it could not be opened again (it stays closed). One that is not open (a dead view) is opened by the
// window: { reopen: true }.
handle("sessions:setPrompt", async (sessionId, own, command = "") => {
  if (!isSessionId(sessionId)) return { refused: `Invalid session id: ${sessionId}` };
  await keeper.whenIdle(sessionId);
  const entry = open.get(sessionId);
  const live = entry
    ? async () => {
        const res = await entry.handle.setPrompt(promptFor(sessionId));
        if (res?.applied) keeper.activity(sessionId); // another prompt has no fresh cache entry: the keeper waits for a turn
        return res;
      }
    : null;
  const reopen = entry ? () => reopenInPlace(sessionId, entry.cwd) : null;
  return saveSetup({ ...restartGuards(sessionId), sessionId, own, command, prompts, commands, live, reopen });
});

/** The session's Copilot again, right after a restart for a new setup closed it (saveSetup calls it with nothing
 *  awaited between the close and this; while the close ran, historyBusy refused any other open). It opens as
 *  sessions:open opens it: on the command now stored, a resume, or the create again of a session without a turn
 *  (design 4.6). But the window keeps its view, so none of the replay's turns reach it (openSession, `inPlace`).
 *  The save is the user's restart: a failed start of the new command that the runtime module still holds is tried
 *  again (`retry`, as sessions:open `restart`). Resolves the options for the view's header; a failure is worded for
 *  the window, and the session stays closed. */
async function reopenInPlace(sessionId, cwd) {
  try {
    return (await resumeSession(sessionId, cwd, { inPlace: true, retry: true })).configOptions;
  } catch (e) {
    throw new Error(friendly(e));
  }
}

// `feedback`: the text of the card's "Reject with feedback"; the handle sends it only with a reject (sdk-permissions
// resultFor), so a dismissal or an approval never carries one
handle("permission:answer", async (sessionId, reqId, optionId, feedback) => {
  return getOpen(sessionId).handle.answerPermission(reqId, optionId || null, feedback); // the window's falsy answer: cancelled
});

// the window's answer to a question of the agent (design 5.1): { answer, wasFreeform }, or null to cancel it. false:
// the question is no longer open (or the answer is none it takes)
handle("question:answer", async (sessionId, reqId, answer) => {
  const { handle: session } = getOpen(sessionId);
  return session.answerQuestion(String(reqId), answer ?? null);
});

// The three calls answer with the view session:limit carries ({ rev, limit, card }): an answer can overtake the events
// sent before it, and the window ignores a view older than the last one it applied.
handle("limit:get", async (sessionId) => {
  return getOpen(sessionId).limit.view();
});

// the session's credit limit from the window: null for none. The runtime's refusal is the error
handle("limit:set", async (sessionId, value) => {
  const entry = getOpen(sessionId);
  if (value !== null && !(Number.isFinite(value) && value > 0)) throw new Error("The credit limit must be a positive number.");
  await entry.handle.setCreditLimit(value);
  return entry.limit.view();
});

// the window's answer to the card of a reached limit: "continue" (the window then sends `Continue.`) or "stop". false:
// no card is open, or the limit was not raised. After "stop" the view, sent as session:limit too, says whether the queue
// is still held (a stopped card) or not (none: the limit was raised already). "continue" sends no event: the window
// applies the answer's view once it has started `Continue.`, which must come before the queue. It also leaves the
// keeper alone: a ping or compaction must not start before that prompt, which ends the keeper's pause anyway
handle("limit:answer", async (sessionId, answer) => {
  if (answer !== "continue" && answer !== "stop") throw new Error("Bad answer to the credit limit card.");
  const entry = getOpen(sessionId);
  if (answer === "continue") return entry.limit.answered(answer) && entry.limit.view();
  const cut = entry.limit.view().card?.kind === "cut";
  if (!changeLimit(sessionId, entry, (state) => state.answered(answer))) return false;
  if (cut) entry.chain.start(); // the blocked turn's chain ends, and nothing is forwarded
  send("session:limit", { sessionId, ...entry.limit.view() });
  return entry.limit.view();
});

// the window's decision on a plan-mode exit request (design 5.2): { approved: true, selectedAction }, { approved:
// false, feedback? }, or null to cancel it. false: the request is no longer open (or the decision is none it takes)
handle("planExit:answer", async (sessionId, reqId, decision) => {
  const { handle: session } = getOpen(sessionId);
  return session.answerPlanExit(String(reqId), decision ?? null);
});

handle("relay:rename", async (sessionId, name) => {
  const { relay } = getOpen(sessionId);
  if (!relay) throw new Error("This session is not connected to copilot-relay.");
  return relay.rename(name);
});

handle("dialog:pickDir", async (title, defaultPath) => {
  const r = await dialog.showOpenDialog(win, { title: title || "Folder for the new session", ...(typeof defaultPath === "string" && isDirectory(defaultPath) ? { defaultPath } : {}), properties: ["openDirectory", "createDirectory"] });
  return r.canceled ? null : r.filePaths[0];
});

handle("dialog:pickFile", async (title, defaultPath) => {
  const r = await dialog.showOpenDialog(win, { title: title || "Choose a file", ...(typeof defaultPath === "string" && existsSync(defaultPath) ? { defaultPath } : {}), properties: ["openFile"] });
  return r.canceled ? null : r.filePaths[0];
});

handle("settings:get", async () => ({
  copilotCommand: loadSettings().copilotCommand ?? "",
  effective: settingsCommand().command,
  platform: process.platform,
  relay: loadSettings().relay !== false,
  relayAvailable: Boolean(RelayClient),
  relayUrl: relayConfig().url,
  contextTier: normalizeTier(loadSettings().contextTier) ?? "default",
  queueMidTurn: loadSettings().queueMidTurn === true,
  // Copilot's own queue for messages typed during a turn (design 4.2, task 4.7): off unless saved on, also in a file
  // from before the option; steerAvailable: the backend has it
  steerMidTurn: loadSettings().steerMidTurn === true,
  steerAvailable: backend.steering === true,
  approveFallback: loadSettings().approveFallback !== false,
  activityPanel: normalizePanelMode(loadSettings().activityPanel),
  brokerRepo: loadSettings().brokerRepo ?? "",
  brokerRepoDefault: defaultBrokerRepo(),
  promptDefault: typeof loadSettings().promptDefault === "string" ? loadSettings().promptDefault : null,
  promptChild: typeof loadSettings().promptChild === "string" ? loadSettings().promptChild : null,
  promptTemplates: normalizeTemplates(loadSettings().promptTemplates),
  defaultPartDefault: DEFAULT_PART,
  defaultPart: defaultPartOf(loadSettings()), // the one a session starts with now (for the prompt editors)
  childPartDefault: CHILD_PART,
  cacheKeeper: normalizeKeeperSettings(loadSettings().cacheKeeper),
  // local Ollama models: the setting, and the last look for them (null: none yet)
  localModels: normalizeLocalModels(loadSettings().localModels),
  localDiscovery: discovery.get(),
}));
handle("settings:set", async (s) => {
  // only the sent keys change; a refused value throws, and the window shows why it was not saved
  saveSettings(applySettings(loadSettings(), s));
  if (s.cacheKeeper !== undefined) keeper.replan();
  return true;
});

// ---------- Copilot hooks ----------
//
// The Hooks section of Settings: the app's own hook files (hook-store.mjs), and the open sessions that read them again
// after a change (hook-reload.mjs). Design 2026-12-29-hooks-settings.

const hookStore = createHookStore({ copilotHome, home: os.homedir(), platform: process.platform });
const hookGit = createGit(runProgram, { timeoutMs: 5000 });
/** The git roots of the last hooks:scopes answer: the only repositories the window may name. */
let hookScopes = new Set();
/** Counts the writes: a session that was starting during one may have read the files before it, and is not in `open`
 *  yet for `changed` (createSession, openSession). */
let hookWrites = 0;

const hookReloader = createHookReloader({
  sessions: () => [...open].map(([id, entry]) => ({ id, root: entry.gitRoot })),
  idle: (sessionId) => {
    const entry = open.get(sessionId);
    return Boolean(entry) && !turnRunning(entry) && entry.handle.runningAgents.length === 0;
  },
  reload: (sessionId) => open.get(sessionId).handle.reloadHooks(),
  onFailed: (sessionId, error) => {
    const message = friendly(error);
    console.warn(`[hooks] session ${sessionId} did not read the changed hooks: ${message}`);
    send("hooks:reloadFailed", { sessionId, message });
  },
});

/** The git root of a folder, null outside a repository; undefined (and a line in the log) when git does not tell. */
async function gitRootOf(dir) {
  try {
    return (await hookGit.where(dir))?.root ?? null;
  } catch (e) {
    if (e.code !== "NOCWD") console.warn(`[hooks] no git root for ${dir}: ${e.message}`); // NOCWD: the folder is gone
    return undefined;
  }
}

/** Which repository's hooks an open session has; the open does not wait for it. */
async function readGitRoot(entry) {
  entry.gitRoot = await gitRootOf(entry.cwd);
}

function checkHookRoot(root) {
  if (root !== null && !hookScopes.has(root)) throw new Error("Unknown repository.");
}

/** A write of the store, then the reload of the sessions in its scope. A file changed on disk since the window read it
 *  is an answer, not an error: of an error the window gets only the text. */
function writeHooks(root, write) {
  checkHookRoot(root);
  let result;
  try {
    result = write();
  } catch (e) {
    if (e.code === "HOOKS_CHANGED") return { changed: true, message: e.message };
    throw e;
  }
  hookWrites++;
  hookReloader.changed(root);
  return result;
}

handle("hooks:scopes", async () => {
  const dirs = [...knownFolders];
  const roots = [];
  const lookUp = async () => {
    while (dirs.length) roots.push(await gitRootOf(dirs.shift()));
  };
  await Promise.all(Array.from({ length: 8 }, lookUp)); // at most 8 gits at a time
  hookScopes = new Set(roots.filter(Boolean));
  return [...hookScopes].sort();
});
handle("hooks:list", async (root) => {
  checkHookRoot(root);
  return { ...hookStore.list(root), events: EVENTS };
});
// the hooks of other files, plugins and policy, read-only. A runtime without the call (or no runtime) is `failed`: the
// app's own hooks work without it
handle("hooks:others", async (root) => {
  checkHookRoot(root);
  try {
    const { file } = hookStore.list(root);
    const answer = await runtime.withClient({ command: settingsCommand().command, deadlineMs: 10_000 }, (client) => client.rpc.hooks.discover(root ? { projectPaths: [root] } : {}));
    return { ...otherHooks(answer, file, process.platform), failed: null };
  } catch (e) {
    return { hooks: [], warnings: [], errors: [], failed: friendly(e) };
  }
});
handle("hooks:save", async (root, input, rev) => writeHooks(root, () => ({ id: hookStore.save(root, input, rev) })));
handle("hooks:delete", async (root, id, rev) => writeHooks(root, () => (hookStore.remove(root, id, rev), {})));
handle("hooks:setEnabled", async (root, id, on, rev) => writeHooks(root, () => (hookStore.setEnabled(root, id, on === true, rev), {})));

// ---------- broker restart ----------

const restarter = createRestarter({
  fx: realEffects({ reconnect: (ms) => reconnectClients([...open.values()].map((e) => e.relay).filter(Boolean), ms) }),
  notify: (s) => send("broker:restart", s),
});
const defaultBrokerRepo = () => {
  const script = relayConfig().brokerScript;
  return script ? path.dirname(script) : "";
};

handle("broker:status", async () => {
  const working = [...open.values()].filter((e) => e.working || waitsForUser(e.handle)).length;
  let brokerSessions = 0;
  try {
    const health = await (await fetch(`${relayConfig().url}/health`, { signal: AbortSignal.timeout(2000) })).json();
    const n = health?.brokerSessions;
    brokerSessions = Number.isInteger(n) ? n : 0;
  } catch {}
  return { ...restarter.snapshot(), working, brokerSessions };
});
// The folder in the field, as shown: no fallback to the default here (the window fills the field with it), so an empty
// field is refused by Check instead of running in a folder the field does not show.
handle("broker:restart", async (repo) =>
  restarter.start({ repo: String(repo ?? "").trim(), url: relayConfig().url, copilotHome: process.env.COPILOT_HOME || undefined }),
);

// ---------- links ----------

const WEB_LINK = /^(https?|mailto):/i;

// File types that default apps display rather than run. Everything else (installers, scripts, shortcuts,
// app bundles, unknown types…) is only shown in the file manager: an allowlist, because a list of dangerous
// extensions is never complete.
const SAFE_TO_OPEN = new Set(
  (
    // Deliberately small. Not here: source code and scripts (an installed interpreter may run them: .py, .lua, .mjs…),
    // html/svg/xml (script in the browser), Office/RTF/OpenDocument (macros, OLE/DDE). Those are revealed instead.
    "txt text md markdown rst adoc log csv tsv json jsonc json5 ndjson yaml yml toml diff patch " +
    "bmp ico tif tiff avif heic pdf"
  )
    .split(" ")
    .concat(Object.keys(IMAGE_TYPES)), // every attachable image type can also be opened
);

// folders with these extensions are app/plugin packages that the OS launches instead of browsing
const PACKAGE_DIRS = new Set(
  "app bundle framework plugin kext prefpane appex xpc workflow action saver qlgenerator mdimporter component pkg mpkg".split(" "),
);

function openWeb(url) {
  if (WEB_LINK.test(url)) shell.openExternal(url);
}

/** One entry point for every link click: web links go to the browser, safe files open, anything else is revealed. */
handle("open:link", async (cwd, target) => {
  const t = String(target ?? "");
  if (WEB_LINK.test(t)) return void (await shell.openExternal(t));
  // other URI schemes are refused; "main.mjs:42" (file:line) and "C:\\x" (drive) are paths, not schemes
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(t) && !/^file:/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) throw new Error(`Unsupported link: ${t}`);
  // resolveTarget returns the real local path: symlinks resolved (a "notes.txt" link may point at an app), none remote
  const file = await resolveTarget(cwd, t);
  const st = await stat(file);
  // Windows ignores trailing dots and spaces ("payload.exe." runs payload.exe), so drop them before reading the extension
  const name = process.platform === "win32" ? path.basename(file).replace(/[. ]+$/, "") : path.basename(file);
  const ext = path.extname(name).slice(1).toLowerCase();
  let safe;
  // "v1.2" or "conf.d" open; "Tool.app" would launch, and on Windows "x.{GUID}" is a shell object, not a folder
  if (st.isDirectory()) safe = !PACKAGE_DIRS.has(ext) && !ext.startsWith("{");
  else if (ext) safe = SAFE_TO_OPEN.has(ext);
  else safe = false; // no extension: the OS would pick a handler by sniffing the content (.desktop, scripts…)
  if (!safe) {
    shell.showItemInFolder(file);
    return "revealed";
  }
  const err = await shell.openPath(file);
  if (err) throw new Error(err);
  return "opened";
});

// Network locations (mounts, mapped drives), read at most every 30 s. `mount` can hang on a dead NFS server: it is
// killed after 5 s and a failure gives a null table (then only the trusted roots are checked automatically).
// powershell by absolute path: a search can include the working directory on Windows
const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const locations = createLocationTable({
  platform: process.platform,
  powershell,
  timeoutMs: 5000, // also when the killed process never reports back (uninterruptible I/O)
  readFile: (p) => readFile(p, "utf8"),
  exec: (file, args) =>
    new Promise((resolve, reject) => execFile(file, args, { timeout: 5000, killSignal: "SIGKILL", windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))),
});
const isNetwork = async (real, reading = locations.get()) => {
  const table = await reading;
  return table ? isNetworkLocation(real, table) : false;
};

/** Where a path the agent decides may be looked at on disk without a click: a local path and (without a location
 *  table) one inside the home or a session folder. Resolves the rule as a predicate for the current table. */
async function automaticCheckRule() {
  const home = os.homedir();
  const table = await locations.get();
  // real paths too, so a symlinked home is not refused at its first hop. Only needed without a table, where just home
  // is trusted enough to resolve (resolving touches the disk); the session folders stay as text.
  const trustedRoots = new Set([home, ...knownFolders]);
  if (!table) {
    const real = await localRealpath(home).catch(() => null);
    if (real) trustedRoots.add(real);
  }
  return (p) => allowsAutomaticCheck(p, { table, trustedRoots: [...trustedRoots], platform: process.platform });
}

/** One path against that rule, applied as files:check applies it (every component and link target on the way): the
 *  changes browser's trigger, which runs git where the path leads. */
async function allowAutomatic(abs) {
  return passesAutomaticCheck(abs, await automaticCheckRule());
}

// Which file mentions of a message exist? Agent text decides the paths, so nothing is looked at on disk unless the
// rule above allows it.
handle("files:check", async (base, candidates) => {
  const allow = await automaticCheckRule();
  const list = (Array.isArray(candidates) ? candidates : []).map(String);
  return checkCandidates(list, { base: base ? String(base) : null, home: os.homedir(), allow, platform: process.platform });
});

// ---------- changes browser ----------

/** The session id of a changes:* call: a Copilot session id or a session open in this app. */
function knownSession(sessionId) {
  if (typeof sessionId !== "string" || !(isSessionId(sessionId) || open.has(sessionId))) throw new Error("Unknown session");
  return sessionId;
}

/** The session folder the window names with a changes:* call, when main knows it from a session. */
const knownFolder = (cwd) => (knownFolders.has(cwd) ? cwd : null);
handle("changes:list", async (sessionId, cwd, rels) => {
  const folder = knownFolder(cwd);
  await tracker.settled(knownSession(sessionId)); // a list asked for as a turn ends has the turn's last edits
  return changes.list(sessionId, folder, Array.isArray(rels) ? rels : []);
});
// what changes:list would give as its `signature` now; asked for every few seconds while the panel is on screen
handle("changes:signature", async (sessionId, cwd, rels) => {
  const folder = knownFolder(cwd);
  await tracker.settled(knownSession(sessionId));
  return changes.signature(sessionId, folder, Array.isArray(rels) ? rels : []);
});
handle("changes:commits", async (sessionId, root, rel) => changes.commits(knownSession(sessionId), root, rel));
handle("changes:diff", async (sessionId, root, rel, version, cwd) => changes.diff(knownSession(sessionId), root, rel, version, knownFolder(cwd)));
// null when the dialog is cancelled, else { root } or { message }
handle("changes:add", async (sessionId) => {
  knownSession(sessionId);
  const r = await dialog.showOpenDialog(win, { title: "Repository to add", properties: ["openDirectory"] });
  return r.canceled ? null : changes.add(sessionId, r.filePaths[0]);
});
// the text of the listed files ([root, rel] each, as the window has them); a newer query cancels the older one
const changesSearch = createChangesSearch({
  // with the repositories of the session's folder, which are listed also before they are recorded
  async session(id, cwd) {
    const record = records.session(id);
    if (!cwd) return record;
    // repoOf adds the folder's own root; those inside it are in rootsOf since the changes:list that gave these files
    await fileTree.repoOf(cwd).catch(() => null);
    return { ...record, repos: [...record.repos, ...fileTree.rootsOf(cwd).map((root) => ({ root }))] };
  },
  allowRule: automaticCheckRule,
});
handle("changes:search", async (sessionId, query, items, cwd) => {
  if (typeof query !== "string") throw new Error("Bad search request");
  return changesSearch.search(knownSession(sessionId), query, items, knownFolder(cwd));
});
handle("changes:remove", async (sessionId, root) => {
  await changes.remove(knownSession(sessionId), root); // a failure reaches the window; the reset below runs only on success
  tracker.forgetSeen(sessionId); // the agent's next edit there records the repository again, with a new start point
});

handle("tree:status", async (cwd, repos) => fileTree.status(cwd, repos));
// a UI check holds the reads of one folder ("<its name>:<ms>"), as a slow disk does; a packaged app never reads it
const [slowFolder, slowMs] = (!app.isPackaged && process.env.COPILOT_RELAY_TREE_DELAY?.split(":")) || [];
handle("tree:read", async (cwd, rel, o) => {
  if (slowFolder && path.basename(String(cwd)) === slowFolder) await new Promise((r) => setTimeout(r, Number(slowMs)));
  return fileTree.read(cwd, rel, { automatic: o?.automatic === true });
});

// Real paths files:read has returned in this run: the only ones files:watch and the edits accept.
const readablePaths = new Set();
// A click on a file link: the text for the preview pane, { outside } until confirmed for files outside the viewing folder
handle("files:read", async (baseCwd, target, { viewingCwd, confirmed = false } = {}) => {
  const r = await resolvePreview({ baseCwd, target, viewingCwd, confirmed: confirmed === true }, { isNetwork });
  if (r.path && !r.outside) readablePaths.add(r.path);
  return r;
});

// A file opened from a link in the chat is remembered for the session (only one files:read returned in this run).
handle("changes:opened", async (sessionId, p) => {
  knownSession(sessionId);
  if (typeof p !== "string" || !readablePaths.has(p)) throw new Error("This file was not opened in the preview");
  records.addOpened(sessionId, p);
});
handle("changes:forget-opened", async (sessionId, p) => {
  records.removeOpened(knownSession(sessionId), p);
});

// The file on show in the preview; a change makes the renderer read it again (files:read decides what it may see).
const fileWatcher = createFileWatcher({ onChange: (p) => send("files:changed", p) });
handle("files:watch", async (p) => {
  if (p == null) return fileWatcher.set(null);
  if (typeof p !== "string" || !readablePaths.has(p)) throw new Error("This file was not opened in the preview");
  fileWatcher.set(p);
});

// Editing a file of the preview: main keeps the bytes an edit started from and compares them with the disk.
const fileEdit = createFileEdit({
  allowed: (p) => readablePaths.has(p),
  // the editor is locked during a save: it does not wait for PowerShell (files:read did, before the edit could start)
  isNetwork: (p) => isNetwork(p, locations.latest()),
  merge: createMerger({ run: runProgram, tmpRoot: app.getPath("temp") }),
  replaceFile: createFileWriter({ backupDir: path.join(app.getPath("userData"), "edit-backups") }),
});
handle("files:edit", (p) => fileEdit.edit(p));
handle("files:peek", (p, baseId) => fileEdit.peek(p, baseId));
handle("files:refresh-edit", (p, text, baseId) => fileEdit.refresh(p, text, baseId));
handle("files:save", (p, text, baseId, confirmed) => fileEdit.save(p, text, baseId, confirmed));
handle("files:edit-end", (p) => fileEdit.end(p));

let unsavedFiles = []; // the names of the files with unsaved changes, as the page last sent them
handle("files:unsaved", (names) => {
  unsavedFiles = Array.isArray(names) ? names.filter((name) => typeof name === "string") : [];
});
/** The page with the edits is gone (its window closed, another page loaded, a crash). A running save still ends. */
function forgetEdits() {
  fileEdit.endAll();
  unsavedFiles = [];
}

handle("paste:saveImage", async (bytes, mime) => {
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error("Empty image");
  if (bytes.length > 50 * 1024 * 1024) throw new Error("Image is larger than 50 MB");
  const ext = EXT_FOR_MIME[mime]; // the renderer converts other image types to PNG first
  if (!ext) throw new Error(`Unsupported image type: ${mime}`);
  const dir = await pasteDir();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const file = path.join(dir, `paste-${stamp}-${randomUUID().slice(0, 6)}.${ext}`);
  await writeFile(file, bytes, { mode: 0o600, flag: "wx" }); // wx: never follow or overwrite an existing file
  return file;
});

async function pasteStats() {
  const { current: dir, files } = await listPastes();
  const sizes = await Promise.all(files.map((f) => stat(f).then((s) => s.size, () => 0)));
  return { dir: dir ?? `${path.join(os.tmpdir(), "copilot-sessions-…")} (created on the first paste)`, count: files.length, size: fmtBytes(sizes.reduce((a, b) => a + b, 0)) };
}

// Images shown in the chat (thumbnails and the viewer). Larger than the attach limit: a full-size screenshot should
// still preview. Shown without a click only from the session folder or our paste folders: a path can also come from
// a relay message or from an agent reply quoting one, and reading local files must not be triggered from outside
// this window. `clicked` (the user clicked "Click to load") lifts that folder rule, nothing else.
const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
handle("images:load", async (cwd, src, { clicked = false } = {}) => {
  const t = String(src ?? "");
  const fallbackName = path.basename(t.replace(/[?#].*$/, "")) || "image";
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^file:/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) return { problem: "is not a local file", name: fallbackName };
  let roots;
  if (!clicked) {
    const { current, older } = await pasteFolders();
    const own = [current];
    for (const d of older) if (d && (await isOwnPasteDir(d))) own.push(d);
    roots = [cwd, ...own].filter(Boolean).map((d) => path.resolve(d));
    // first by the text alone, before anything on that path is touched (a mapped drive or automount would contact
    // the remote host), with and without %xx decoding as resolveTarget tries both
    const home = os.homedir();
    const lexical = [lexicalPath(t, cwd, home), lexicalPath(t, cwd, home, process.platform, { decode: false })];
    if (lexical.some((c) => !c || !roots.some((r) => isInside(c, r)))) return { outside: true, name: fallbackName };
  }
  let real;
  try {
    real = await resolveTarget(cwd, t); // refuses network paths (also through links), resolves file:, ~ and relative
  } catch (e) {
    return { problem: e.message, name: fallbackName };
  }
  const name = path.basename(real);
  if (!clicked) {
    // then by the real path: a symlink inside the folder may point anywhere
    const realRoots = [];
    for (const d of roots) {
      const r = await localRealpath(d).catch(() => null);
      if (r) realRoots.push(r);
    }
    if (!realRoots.some((r) => isInside(real, r))) return { outside: true, name };
  }
  const r = await readImage(real, MAX_PREVIEW_BYTES);
  if (r.problem) return { problem: r.problem, name };
  if (r.tooBig) return { problem: `is too large to preview (${fmtBytes(r.tooBig)})`, name };
  return { dataUrl: `data:${r.block.mimeType};base64,${r.block.data}`, name };
});

handle("images:config", async () => ({ mimes: Object.keys(EXT_FOR_MIME), maxBytes: MAX_IMAGE_BYTES, maxSide: MAX_IMAGE_SIDE }));

handle("app:build-info", async () => buildInfo);

handle("storage:get", async () => ({ pastes: await pasteStats(), settingsFile: settingsFile() }));

handle("storage:openPastes", async () => {
  const dir = await currentPasteDir(); // viewing must not create a folder
  if (!dir) throw new Error("There is no paste folder right now (none yet, or the system cleaned it). It is created on the next paste.");
  const err = await shell.openPath(dir);
  if (err) throw new Error(err);
});

handle("storage:clearPastes", async () => {
  const { older, files } = await listPastes();
  const results = await Promise.allSettled(files.map((f) => rm(f, { force: true })));
  const failed = results.filter((r) => r.status === "rejected");
  // older folders that are now empty are removed (rmdir only removes empty ones) and forgotten; for the legacy
  // fixed-name folder its "copilot-sessions-<uid>" parent too
  for (const d of older) {
    if (!(await isOwnPasteDir(d))) continue;
    await rmdir(d).catch(() => {});
    if (LEGACY_PASTE_DIRS.includes(d)) await rmdir(path.dirname(d)).catch(() => {});
  }
  // (folders removed here drop out of previousPasteDirs the next time a paste folder is saved; rewriting the
  // settings here could race with that save)
  if (failed.length) throw new Error(`${failed.length} of ${files.length} file(s) could not be deleted: ${failed[0].reason?.message}`);
  return files.length;
});

handle("clipboard:write", async (text) => clipboard.writeText(String(text ?? "")));

handle("shell:openPath", async (p) => {
  requireDir(p);
  return shell.openPath(p);
});

// ---------- scheduled scripts ----------

const jobNotifications = new Set(); // referenced until closed or clicked, or GC can drop the click handler
const JOB_ICONS = { success: "✓", timeout: "⏱" };

function sendToWindow(channel, payload) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
}

function openJobRun(payload) {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    sendToWindow("jobs:openRun", payload);
  } else {
    createWindow(); // macOS: the app keeps running with no window
    win.webContents.once("did-finish-load", () => sendToWindow("jobs:openRun", payload));
  }
}

function startScheduler() {
  scheduler = new JobScheduler({
    dir: app.getPath("userData"),
    secrets: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (s) => safeStorage.encryptString(s).toString("base64"),
      decrypt: (b) => safeStorage.decryptString(Buffer.from(b, "base64")),
    },
    onChanged: () => sendToWindow("jobs:changed"),
    onRunFinished: (run, job, notify) => {
      const payload = { jobId: job.id, runId: run.id, status: run.status };
      sendToWindow("jobs:runFinished", payload);
      if (!notify) return;
      const icon = JOB_ICONS[run.status] ?? "✗";
      const n = notification({ title: `${icon} ${job.name}`, body: run.summary });
      if (!n) return;
      jobNotifications.add(n);
      n.on("click", () => {
        jobNotifications.delete(n);
        openJobRun({ jobId: job.id, runId: run.id });
      });
      n.on("close", () => jobNotifications.delete(n));
      n.show();
    },
  });
  scheduler.start();
}

handle("jobs:list", () => scheduler.list());
handle("jobs:save", (input) => scheduler.save(input));
handle("jobs:delete", (id) => scheduler.remove(id));
handle("jobs:setEnabled", (id, on) => scheduler.setEnabled(id, on));
handle("jobs:runNow", (id) => scheduler.runNow(id));
handle("jobs:runs", (jobId) => scheduler.runs(jobId));
handle("jobs:run", (jobId, runId) => scheduler.run(jobId, runId));
handle("jobs:previewSchedule", (expr) => scheduleInfo(expr, new Date(), 3));

// ---------- window ----------

// A UI-check run's window (UI_CHECK): shown without being activated, off every screen, never focusable (nothing can
// activate it later either) and without a taskbar button; its page is drawn and its timers run at full pace all the
// same (backgroundThrottling, and the switch at UI_CHECK). The page itself is the same: the driver sets its size and
// makes it act as a focused one over the DevTools protocol.
const UI_CHECK_WINDOW = { show: false, x: -10000, y: -10000, focusable: false, skipTaskbar: true };

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 480,
    title: "Copilot Sessions",
    backgroundColor: "#0d1117",
    autoHideMenuBar: true,
    icon: path.join(here, "build", "icon.png"), // window/taskbar icon on Windows and Linux (macOS uses the bundle icon)
    ...(UI_CHECK ? UI_CHECK_WINDOW : {}),
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      ...(UI_CHECK ? { backgroundThrottling: false } : {}),
    },
  });
  if (UI_CHECK) win.showInactive();
  // The renderer handles link clicks (it knows the session folder) through open:link. These are the fallback for
  // anything that still tries to navigate: web links use the same allowlist, everything else is blocked.
  // no zoom of the whole window (pinch, Ctrl+wheel): the renderer scales only the text of the chat and the changes browser
  // set once the page has loaded (and again after a reload): before that it rejects ("Render frame was disposed")
  win.webContents.on("did-finish-load", () => win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {}));
  win.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) windowLoad++;
  });
  win.webContents.on("did-navigate", forgetEdits); // a reload, however it came
  win.webContents.on("render-process-gone", forgetEdits);
  win.webContents.on("zoom-changed", () => win.webContents.setZoomFactor(1));
  if (mainLog) attachRendererLog(win.webContents, mainLog);
  win.on("focus", () => quota.get().catch(() => {}));
  win.webContents.setWindowOpenHandler(({ url }) => {
    openWeb(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (url !== win.webContents.getURL()) {
      e.preventDefault();
      openWeb(url);
    }
  });
  // Electron has no context menu of its own: offer the usual edit actions for the selection / text fields
  win.webContents.on("context-menu", (_e, p) => {
    const items = [];
    if (p.isEditable) items.push({ role: "cut", enabled: p.editFlags.canCut });
    if (p.selectionText || p.isEditable) items.push({ role: "copy", enabled: p.editFlags.canCopy });
    if (p.isEditable) items.push({ role: "paste", enabled: p.editFlags.canPaste });
    if (p.linkURL && WEB_LINK.test(p.linkURL)) items.push({ label: "Copy link", click: () => clipboard.writeText(p.linkURL) });
    items.push({ type: "separator" }, { role: "selectAll" });
    Menu.buildFromTemplate(items).popup({ window: win });
  });
  win.loadFile(path.join(here, "renderer", "index.html"));
  win.on("close", (e) => {
    if (!confirmLeaving()) e.preventDefault();
  });
  win.on("closed", () => {
    win = null;
    forgetEdits(); // macOS: the app goes on without a window
  });
}

// A UI check answers the questions below through this file ({ answer: a button's label, asked: [] }, see driver.mjs),
// without an answer with their first button; a packaged app never reads it.
const answersFile = !app.isPackaged && process.env.COPILOT_RELAY_ANSWERS_FILE;
function answerFromFile(options) {
  const { answer = options.buttons[0], asked } = JSON.parse(readFileSync(answersFile, "utf8"));
  writeFileSync(answersFile, JSON.stringify({ answer, asked: [...asked, { message: options.message, detail: options.detail }] }));
  return options.buttons.indexOf(answer);
}

/** Asks before something is lost: `action` or Cancel. One question at a time: a way out tried while one is open (a
 *  signal, the dock) counts as Cancel. */
let asking = false;
function confirmLoss(action, { message, detail }) {
  if (asking) return false;
  asking = true;
  try {
    const options = { type: "warning", buttons: [action, "Cancel"], defaultId: 1, cancelId: 1, message, detail };
    if (answersFile) return answerFromFile(options) === 0;
    const parent = win && !win.isDestroyed() ? win : null;
    return (parent ? dialog.showMessageBoxSync(parent, options) : dialog.showMessageBoxSync(options)) === 0;
  } finally {
    asking = false;
  }
}

// Quitting kills every Copilot process, so a child that has not reported would be lost, and the unsaved edits go with the
// page. The close and before-quit events come in either order (macOS: before-quit first), so the answer is remembered for
// the rest of the quit.
let leavingConfirmed = false;
function confirmLeaving() {
  if (leavingConfirmed) return true;
  const question = quitQuestion(unreportedChildren(open.values()).length, unsavedFiles);
  if (!question) return true;
  leavingConfirmed = confirmLoss("Quit", question);
  return leavingConfirmed;
}

// After a reload the views are gone but main keeps every process: a child's permission card would be lost for good
// and Close all sub-sessions would not reach it. So its work is stopped first, with the user's consent. Reopen cards
// of sessions that stay open come back when their view is opened again (sessions:open). Unsaved edits go with the page.
let windowReloads = 0; // a reload takes every card with it: a request answered across one cannot be kept (delegation:answer)
async function confirmedReload(reload) {
  const parent = win && !win.isDestroyed() ? win : null;
  if (!parent) return;
  const children = [...open].filter(([, e]) => e.parentSessionId).map(([id]) => id);
  const asked = unsavedFiles;
  if (children.length || pendingRequests.size || asked.length) {
    const reopens = [...reopenCards.values()].filter((c) => children.includes(c.sessionId)).length;
    if (!confirmLoss("Reload", reloadWarning(children.length, pendingRequests.size, reopens, asked))) return;
    // counted before the children are closed: a start that fails during that wait must already see the reload
    windowReloads++;
    await Promise.all(children.map((id) => closeEntry(id).catch(() => {})));
    // typed during that wait: not what the yes was for
    if (unsavedFiles.some((name) => !asked.includes(name)) && !confirmLoss("Reload", reloadWarning(0, 0, 0, unsavedFiles))) {
      windowReloads--; // the page and its cards stay
      for (const sessionId of children) send("session:exit", { sessionId, code: null, signal: "stopped for the reload" });
      return;
    }
    pendingRequests.clear();
    keeper.replan(); // the parents' cards are gone
  } else windowReloads++;
  if (parent.isDestroyed()) return;
  reload(parent.webContents);
}

function notifyIfUnfocused(title, body) {
  if (win && !win.isDestroyed() && win.isFocused()) return;
  notification({ title, body })?.show();
}

/** A system notification, not shown yet; null where there is none. In a UI-check run only a line in the log: the
 *  checks show nothing on the user's desktop. */
function notification(options) {
  if (UI_CHECK) {
    console.info(`[ui-check] notification not shown: ${options.title} | ${options.body}`);
    return null;
  }
  return Notification.isSupported() ? new Notification(options) : null;
}

// The Copilot CLI of the quota query: quitting waits for it to be gone. Every killAll() adds its stopAll() to the
// pending one (a second call finds nothing left to stop and would settle at once), and runtimeStopPending stays set
// until the combined promise settles (the runtime's size() is already 0 while the stop is still running).
// The runtimes stop after the backend's own stop: the close of an SDK session that had no turn deletes it on its
// runtime first, bounded by the backend (design 4.6).
let runtimeStopping = Promise.resolve();
let runtimeStopPending = false;
function killAll() {
  runtimeStopPending = true;
  for (const [sessionId, { handle, relay }] of open) {
    relay?.stop();
    stopHandle(handle);
    keeper.closed(sessionId);
    keeperMarker.clear(sessionId); // of a ping that runs now: its own end may come after the app's
    hookReloader.closed(sessionId);
  }
  open.clear();
  const backendStopped = Promise.resolve()
    .then(() => backend.stopAll())
    .catch(() => {});
  const stopping = (runtimeStopping = Promise.all([runtimeStopping, backendStopped.then(() => runtime.stopAll())]).catch(() => {}));
  stopping.then(() => {
    if (runtimeStopping === stopping) runtimeStopPending = false;
  });
}

// The log file (see main-log.mjs): the console's lines and the window's warnings and errors, for an app without a
// console. Started by the one instance that runs, before anything else it does.
let mainLog = null;
function startMainLog() {
  try {
    mainLog = createFileLog(path.join(app.getPath("userData"), "logs", "main.log"));
  } catch (e) {
    console.warn(`[log] no log file: ${e.message}`);
    return;
  }
  teeConsole(mainLog);
  // only watched: Electron's own handling of an uncaught exception (its error dialog) stays as it was. Node's
  // warnings need nothing more: its printer writes them with console.error, which now writes the file too.
  process.on("uncaughtExceptionMonitor", (err, origin) => mainLog.write("error", [`[main] ${origin}:`, err]));
  console.info(`[log] Copilot Sessions ${buildInfo.version} (${shortCommit(buildInfo)}, ${buildInfo.date ? `built ${buildInfo.date}` : "run from source"}) started (${process.platform} ${process.arch}, Electron ${process.versions.electron})`);
}

/** View → Show Log File: the file in its folder, or the folder when no line could be written to it. */
function showLogFile() {
  if (!mainLog) return dialog.showMessageBox(win, { type: "info", message: "This run has no log file.", detail: "See the console output." });
  if (existsSync(mainLog.file)) return shell.showItemInFolder(mainLog.file);
  shell.openPath(path.dirname(mainLog.file)).then((err) => {
    if (err) dialog.showMessageBox(win, { type: "warning", message: "The log file could not be written.", detail: `${mainLog.file}\n${err}` });
  });
}

// One instance at a time: two would share (and clean up) the same paste folder and settings file.
// Starting the app again focuses the open window instead.
if (!app.requestSingleInstanceLock()) {
  app.quit(); // and nothing else: no login-shell PATH lookup, no window
} else {
  startMainLog();
  app.on("second-instance", () => {
    if (!win) return app.isReady() && createWindow(); // e.g. macOS with the window closed but the app running
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  fixPath();
  try {
    const migrated = migratePromptDefault(loadSettings());
    if (migrated) saveSettings(migrated);
  } catch (e) {
    console.warn(`[session-prompts] could not migrate the default part: ${e.message}`);
  }
  try {
    clearPromptDirs(promptRoot); // the folders of processes an earlier run did not see exit (before any connect)
  } catch (e) {
    console.warn(`[session-prompts] could not clear ${promptRoot}: ${e.message}`);
  }
  keeperMarker.clearAll(); // of keeper turns an earlier run did not end
  app.whenReady().then(() => {
    // the default menu without its zoom items: Ctrl + +/-/0 belong to the text size (see the renderer)
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
        { role: "fileMenu" },
        { role: "editMenu" },
        {
          label: "View",
          submenu: [
            { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => confirmedReload((wc) => wc.reload()) },
            { label: "Force Reload", accelerator: "Shift+CmdOrCtrl+R", click: () => confirmedReload((wc) => wc.reloadIgnoringCache()) },
            { role: "toggleDevTools" },
            { label: "Show Log File", click: () => showLogFile() },
            { type: "separator" },
            { role: "togglefullscreen" },
          ],
        },
        { role: "windowMenu" },
      ]),
    );
    createWindow();
    refreshLinks(); // a broker that is not up yet: the first registration fetches them again
    try {
      startScheduler();
    } catch (e) {
      console.error("Scheduled jobs could not start:", e); // the Schedules section shows the error via jobs:list
    }
    app.on("activate", () => BrowserWindow.getAllWindows().length === 0 && createWindow());
  });
  app.on("window-all-closed", () => {
    killAll();
    if (process.platform !== "darwin") {
      scheduler?.abortAllSync();
      app.quit();
    }
    else leavingConfirmed = false; // the app keeps running and everything was stopped: the next quit asks afresh
  });
  // quitting waits for the stop of the runtimes that killAll started (the backend removes its prompt folders itself)
  // and for the saves of edited files
  let stopsAwaited = false;
  app.on("will-quit", (e) => {
    if (stopsAwaited || !(runtimeStopPending || fileEdit.saving())) return;
    stopsAwaited = true;
    e.preventDefault();
    Promise.all([runtimeStopping, fileEdit.idle()]).then(() => app.quit());
  });
  app.on("quit", () => void contentSearch.close());
  app.on("quit", () => void changesSearch.close());
  app.on("before-quit", (e) => {
    if (confirmLeaving()) {
      killAll();
      scheduler?.abortAllSync();
    } else e.preventDefault();
  });
}
