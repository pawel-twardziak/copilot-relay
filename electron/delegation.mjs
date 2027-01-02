// Pure decisions for delegated child sessions. No Electron imports.
import path from "node:path";
import { childCommandArgs } from "./child-command.mjs";
import { normalizeTier } from "./context-tier.mjs";
import { isRemote } from "./file-access.mjs";
import { isLocalModelId } from "./backend/sdk-local.mjs";

const isChild = (e) => Boolean(e?.parentSessionId);

export function findModelOption(options) {
  return (options ?? []).find((o) => o?.id === "model");
}

const findAgentOption = (options) => (options ?? []).find((o) => o?.id === "agent");

const valuesOf = (option) => [...new Set((option?.options ?? []).map((o) => o.value))];
const list = (values) => values.map((v) => (v === "" ? '"" (default)' : v)).join(", ");

export function resolveConfig(options, { agent, model, inheritedModel } = {}) {
  const sets = [];
  const push = (option, value) => {
    if (value !== option.currentValue) sets.push({ configId: option.id, value });
  };

  const modelOption = findModelOption(options);
  if (model) {
    if (!modelOption) return { error: "This session does not expose a model option, so a model cannot be chosen." };
    const values = valuesOf(modelOption);
    if (!values.includes(model)) return { error: `Unknown model "${model}". Valid models: ${list(values)}.` };
    push(modelOption, model);
  } else if (inheritedModel && modelOption && valuesOf(modelOption).includes(inheritedModel)) {
    push(modelOption, inheritedModel);
  }

  if (agent) {
    const agentOption = findAgentOption(options);
    if (!agentOption) return { error: `Cannot use agent "${agent}": there are no custom agents available.` };
    const values = valuesOf(agentOption);
    if (!values.includes(agent)) return { error: `Unknown agent "${agent}". Valid agents: ${list(values)}.` };
    push(agentOption, agent);
  }

  return { sets };
}

const findEffortOption = (options) => (options ?? []).find((o) => o?.id === "reasoning_effort");

/** The step after the model: the option "reasoning_effort" is read after the model's set, so its values are the new
 *  model's. `""`/null asks for none. */
export function resolveEffort(options, effort) {
  if (!effort) return {};
  const values = valuesOf(findEffortOption(options));
  if (!values.includes(effort)) {
    return { error: `Unknown reasoning effort "${effort}" for this model. Valid efforts: ${values.length ? list(values) : "none"}.` };
  }
  return { set: { configId: "reasoning_effort", value: effort } };
}

/** The model to set explicitly before an effort, so the effort list is that model's: the chosen one, else the
 *  parent's if listed, else the one the session has, else the first named one listed (a session whose live model is
 *  not known yet lists "" (Default) first, which is no model to switch to). */
export function modelForEffort(options, { model, inheritedModel } = {}) {
  const modelOption = findModelOption(options);
  if (model) return model;
  const values = valuesOf(modelOption);
  if (inheritedModel && values.includes(inheritedModel)) return inheritedModel;
  return modelOption?.currentValue || values.find((v) => v);
}

const optionList = (option) => {
  const seen = new Set();
  const out = [];
  for (const o of option?.options ?? []) {
    if (seen.has(o.value)) continue;
    seen.add(o.value);
    out.push({ value: o.value, name: o.name });
  }
  return out;
};

const ECHO_MAX = 200;

/** A model-written value as a note quotes it: one line (control characters become spaces), at most 200 characters. */
const echo = (v) => {
  const t = v.replace(/\p{Cc}/gu, " ");
  return t.length > ECHO_MAX ? `${t.slice(0, ECHO_MAX)}…` : t;
};

/** What main may say about the folder a parent asked for, before anyone approved: "dir" (an existing local folder),
 *  "network" (never looked at: UNC text, or a path main's automatic-check rule refuses) or "missing" (relative, not
 *  there, not a folder, or the check failed). `allow(abs)` is that rule; `isDir(abs)` is asked only once it passed. */
export async function folderState(folder, { allow, isDir }) {
  if (typeof folder !== "string" || !folder) return "missing";
  if (isRemote(folder)) return "network"; // by its text: Windows would contact that host before the user approved anything
  if (!path.isAbsolute(folder)) return "missing";
  const abs = path.resolve(folder);
  try {
    if (!(await allow(abs))) return "network";
    return (await isDir(abs)) ? "dir" : "missing";
  } catch {
    return "missing";
  }
}

/** The approval card's start values from the parent's request. `parent`: { cwd, tier, storedCommand, command,
 *  configOptions, name }; `folderState` is main's verdict on the asked folder (see folderState): cardStart itself never
 *  touches the disk. A value the parent asked for that cannot be taken gets a note and the default; `from` says which
 *  values are the parent's, `addedArgs` the arguments it appended to the parent's command line. `refused` is set (the
 *  parent's answer, no card) when the asked model is a local one the parent does not offer. */
export function cardStart(request, parent, { folderState = "missing", efforts = {}, parentEffort = "" } = {}) {
  const notes = {};
  const from = { cwd: false, tier: false, agent: false, model: false, effort: false, own: false, command: false };
  const str = (v) => (typeof v === "string" ? v : "");

  let cwd = parent.cwd;
  const folder = str(request.folder);
  if (folder) {
    const state = isRemote(folder) ? "network" : folderState; // UNC text never counts as checked
    if (state === "dir" && path.isAbsolute(folder)) {
      cwd = path.resolve(folder);
      from.cwd = true;
    } else if (state === "network") {
      notes.cwd = `Asked for the folder "${echo(folder)}", which is on a network location; network folders are not checked automatically.`;
    } else {
      notes.cwd = `Asked for the folder "${echo(folder)}", which is not an existing absolute path.`;
    }
  }

  let tier = parent.tier;
  const context = str(request.context);
  if (context) {
    const asked = normalizeTier(context);
    if (asked) {
      tier = asked;
      from.tier = true;
    } else {
      notes.tier = `Asked for the context "${echo(context)}", which is not 200k or 1M.`;
    }
  }

  const own = str(request.prompt);
  from.own = own !== "";

  let command = parent.storedCommand;
  let addedArgs = [];
  const asked = str(request.command);
  if (asked) {
    const parsed = childCommandArgs(asked);
    if (parsed.refused) {
      notes.command = `Asked for a command that was not taken: ${parsed.refused}`;
    } else if (parsed.args.length) {
      addedArgs = parsed.args;
      command = `${parent.command} ${addedArgs.join(" ")}`;
      from.command = true;
    }
  }

  const modelOption = findModelOption(parent.configOptions);
  const agentOption = findAgentOption(parent.configOptions);
  const agents = optionList(agentOption);
  const models = optionList(modelOption);

  let agent = "";
  const askedAgent = str(request.agent);
  if (askedAgent) {
    if (agents.some((a) => a.value === askedAgent)) {
      agent = askedAgent;
      from.agent = true;
    } else if (!agentOption) {
      notes.agent = `Asked for the agent "${echo(askedAgent)}", but there are no custom agents available.`;
    } else {
      notes.agent = `Asked for the agent "${echo(askedAgent)}", which is not offered here. Valid agents: ${list(valuesOf(agentOption))}.`;
    }
  }

  let model = "";
  let refused = null;
  const askedModel = str(request.model);
  if (askedModel) {
    if (models.some((m) => m.value === askedModel)) {
      model = askedModel;
      from.model = true;
    } else if (isLocalModelId(askedModel)) {
      // a local helper that is not there now: the parent does the work or asks again, nobody is asked to approve
      refused = `The local model "${echo(askedModel)}" is not available here: Ollama is not running, the model is not installed, or this session was opened before Ollama started (reopen it). Do the work yourself or ask for another model.`;
    } else {
      notes.model = `Asked for the model "${echo(askedModel)}", which is not offered here. Valid models: ${list(valuesOf(modelOption))}.`;
    }
  }

  // The effort is read against the model the card starts with: the asked one, else the parent's current model (shown
  // as "inherited"). A missing key in `efforts` means that model has none.
  const effortModel = model || modelOption?.currentValue || "";
  const effortsOf = (value) => efforts[value] ?? [];
  const listed = effortsOf(effortModel);
  let effort = "";
  const askedEffort = str(request.reasoning_effort);
  if (askedEffort) {
    if (listed.includes(askedEffort)) {
      effort = askedEffort;
      from.effort = true;
    } else {
      notes.effort = `Asked for the effort "${echo(askedEffort)}", which ${echo(effortModel || "the model")} does not offer. Valid efforts: ${listed.length ? list(listed) : "none"}.`;
    }
  } else if (model === "" && parentEffort && listed.includes(parentEffort)) {
    // the owner's decision: a child that keeps the parent's model keeps its live effort too
    effort = parentEffort;
  }

  return {
    cwd,
    tier,
    agent,
    model,
    effort,
    name: request.name,
    own,
    command,
    addedArgs,
    agents,
    models: models.map((m) => ({ ...m, efforts: effortsOf(m.value) })),
    currentModel: modelOption?.currentValue ?? null,
    parentName: parent.name || "the session",
    from,
    notes,
    refused,
  };
}

/** The card's answer as main uses it: an absolute folder, a valid tier, agent, model, effort and name as text (a
 *  blank name means the request's own). */
export function answerFields(fields, { parentCwd, parentTier }) {
  const f = fields && typeof fields === "object" ? fields : {};
  return {
    cwd: typeof f.cwd === "string" && path.isAbsolute(f.cwd) ? path.resolve(f.cwd) : parentCwd,
    tier: normalizeTier(f.tier) ?? parentTier,
    agent: typeof f.agent === "string" ? f.agent : "",
    model: typeof f.model === "string" ? f.model : "",
    name: typeof f.name === "string" ? f.name.trim() : "",
    effort: typeof f.effort === "string" ? f.effort : "",
  };
}

/** What the parent is told when the child is up. */
export function createdText({ name, childCwd, parentCwd }) {
  const tail = "and has started on its task. It will send you its result with report_result.";
  return path.resolve(childCwd) !== path.resolve(parentCwd)
    ? `Session "${name}" was created in the folder "${childCwd}" ${tail}`
    : `Session "${name}" was created ${tail}`;
}

/** The last line of the intro of a child's first message, also said in the child part of its prompt. */
export const REMINDER = "When you are done, always send the result (or a short summary) with report_result.";

export function childPrompt({ parentName, task, folder }) {
  return (
    `[from ${parentName}]\n` +
    (folder ? `[folder ${JSON.stringify(folder)}]\n` : "") +
    `You were started by the session "${parentName}" to do the task below. ` +
    `${REMINDER}\n\n` +
    task
  );
}

/** Rejects with `message` if `promise` is not settled by `deadline` (ms since the epoch). */
export function withDeadline(promise, deadline, message) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

const fileCount = (files) => `${files.length} ${files.length === 1 ? "file" : "files"}`;

const NAMED_FILES = 10;
/** As FileEdits.listOf in the window (renderer/file-edits.js): the broker loads this module, so it takes nothing from there. */
const namesOf = (files) => [...files.slice(0, NAMED_FILES), ...(files.length > NAMED_FILES ? [`and ${files.length - NAMED_FILES} more`] : [])].join("\n");

/** The question asked before the app quits or its window closes: { message, detail }, null with nothing to lose.
 *  `children`: how many sub-sessions have not reported; `files`: the names of the files with unsaved changes. */
export function quitQuestion(children, files) {
  const parts = [];
  if (children) parts.push([`${children} ${children === 1 ? "sub-session has" : "sub-sessions have"} not reported yet.`, "Quitting stops their work."]);
  if (files.length) parts.push([`${fileCount(files)} ${files.length === 1 ? "has" : "have"} unsaved changes.`, namesOf(files)]);
  if (!parts.length) return null;
  return { message: parts.map(([message]) => message).join(" "), detail: parts.map(([, detail]) => detail).join("\n\n") };
}

/** The question asked before a reload: { message, detail } (see the View menu in main.mjs). `reopens`: open reopen
 *  cards of the sessions it stops (the broker asks again when they register anew); `files`: as in quitQuestion. */
export function reloadWarning(children, requests, reopens = 0, files = []) {
  const stopped = children ? `stops ${children} delegated ${children === 1 ? "session" : "sessions"}` : "";
  const dropped = requests ? `discards ${requests} waiting ${requests === 1 ? "request" : "requests"} for a new session` : "";
  const asked = reopens
    ? ` ${reopens} open reopen ${reopens === 1 ? "request of theirs is" : "requests of theirs are"} asked again when they are resumed.`
    : "";
  const lost = files.length ? `discards unsaved changes in ${fileCount(files)}` : "";
  const cards = stopped || dropped ? `A reloaded window cannot show their cards. Stopped sessions stay in the list and can be resumed.${asked}` : "";
  return {
    message: `Reloading ${[stopped, dropped, lost].filter(Boolean).join(", ").replace(/, (?=[^,]*$)/, " and ")}.`,
    detail: [cards, namesOf(files)].filter(Boolean).join("\n\n"),
  };
}

/** Children that still owe their parent a report (delegated or adopted). */
export function unreportedChildren(entries) {
  return [...entries].filter((e) => isChild(e) && !e.reported);
}

/** The relay's own tools, by the server-prefixed title of their tool call: they run without Copilot's prompt
 *  (adopt_session and release_session are approved on the app's link card instead, close_session, set_pinned and
 *  delete_session on its action card; insert_input sends nothing, the user's Enter is its approval). */
export function isRelayTool(title) {
  return /^relay-(send_message|list_sessions|create_session|report_result|adopt_session|release_session|insert_input|close_session|set_pinned|delete_session)$/.test(title ?? "");
}

/** The window's link card for the broker's link_request, shown in the view of `sessionId` (the parent that asked). */
export function linkCardOf(sessionId, { requestId, kind, childKey, childName, childCwd, parentName, task }) {
  return { sessionId, requestId, kind, childSessionId: String(childKey ?? "").replace(/^cli:/, ""), childName, childCwd, parentName, task };
}

/** The window's action card for the broker's action_request (close, pin, unpin, delete), shown in the view of
 *  `sessionId` (the session that asked). `targetSessionId` is null for a key that is not a "cli:" one. */
export function actionCardOf(sessionId, { requestId, op, targetKey, targetName, self, callerName }) {
  const m = /^cli:(.+)$/.exec(String(targetKey ?? ""));
  return { sessionId, requestId, op, targetSessionId: m ? m[1] : null, targetName, self, callerName };
}

export class PendingRequests {
  #byId = new Map();

  add(req) {
    this.#byId.set(req.requestId, req);
  }

  has(id) {
    return this.#byId.has(id);
  }

  take(id) {
    const req = this.#byId.get(id);
    this.#byId.delete(id);
    return req;
  }

  get size() {
    return this.#byId.size;
  }

  clear() {
    this.#byId.clear();
  }

  /** A request of this parent waits for the user's answer (its card is shown). */
  hasParent(parentId) {
    for (const req of this.#byId.values()) if (req.parentSessionId === parentId) return true;
    return false;
  }

  dropForParent(parentId) {
    for (const [id, req] of this.#byId) if (req.parentSessionId === parentId) this.#byId.delete(id);
  }

  /** Drops the requests of `ids` that `parentId` made (a cut of its history removed the turns that asked, task 4.3);
   *  answers the ids dropped. Another parent's request, or one already answered, stays as it is. */
  dropIds(parentId, ids) {
    const dropped = [];
    for (const id of ids) {
      if (this.#byId.get(id)?.parentSessionId !== parentId) continue;
      this.#byId.delete(id);
      dropped.push(id);
    }
    return dropped;
  }
}
