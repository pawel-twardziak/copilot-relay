// The context window tier of a session: Copilot's "default" (200k) or "long_context" (1M). The app keeps an
// override per session, else the Settings default; the SDK backend passes the tier at create and resume and switches
// it live (design 4.5 of the ACP to SDK migration). The window shows it as a synthetic "Context" select.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const CONTEXT_OPTION_ID = "context_tier";
export const INHERIT = "inherit"; // the select's value for "follow the Settings default"

const TIERS = ["default", "long_context"];
const LABEL = { default: "200k", long_context: "1M" };

/** A valid tier, or null. */
export function normalizeTier(value) {
  return TIERS.includes(value) ? value : null;
}

/** A value the Context select can send: a tier, or INHERIT. */
export function isContextChoice(value) {
  return value === INHERIT || normalizeTier(value) !== null;
}

export function effectiveTier(override, globalDefault) {
  return normalizeTier(override) ?? normalizeTier(globalDefault) ?? "default";
}

/** The Context select. `liveSwitch`: the session's handle switches the tier without a restart now (its
 *  `capabilities.liveContextTier`; always on the SDK path, task 4.2): the description says nothing of a restart, and
 *  `_meta.liveSwitch` tells the window so (its line after a change). Without it, the restart wording of the ACP path. */
export function contextOption(override, globalDefault, liveSwitch = false) {
  return {
    id: CONTEXT_OPTION_ID,
    name: "Context",
    category: "_context",
    type: "select",
    description:
      "Context window for this session. 1M needs a model with a long-context tier (e.g. Claude Sonnet 5.5) and may cost more." +
      (liveSwitch ? "" : " Changing it restarts this session's Copilot, unless Copilot can switch it for the current model."),
    currentValue: normalizeTier(override) ?? INHERIT,
    options: [
      { value: INHERIT, name: `Default (${LABEL[effectiveTier(null, globalDefault)]})` },
      { value: "default", name: LABEL.default },
      { value: "long_context", name: LABEL.long_context },
    ],
    ...(liveSwitch ? { _meta: { liveSwitch: true } } : {}),
  };
}

/** Copilot's config options plus the Context select (an earlier copy of it is replaced). `liveTier`: the tier the
 *  session's handle says Copilot runs with (the SDK handle's `liveTier`). `liveSwitch`: as for contextOption. */
export function withContextOption(configOptions, override, globalDefault, liveTier = null, liveSwitch = false) {
  const own = Array.isArray(configOptions) ? configOptions.filter((o) => o?.id !== CONTEXT_OPTION_ID) : [];
  const ours = contextOption(override, globalDefault, liveSwitch);
  // Copilot's live tier wins when it differs (a model change or Copilot itself reset it): the select shows the truth,
  // and picking the other tier again repairs it
  const live = normalizeTier(liveTier);
  if (live && live !== effectiveTier(override, globalDefault)) ours.currentValue = live;
  return [...own, ours];
}

/** Per-session overrides in a small JSON file ({ [sessionId]: tier }); no entry means "follow Settings".
 *  `set` throws when the file can't be written; `copy` and `delete` are bookkeeping after a fork / delete that
 *  already succeeded, so a failed write there is only logged. */
export function createTierStore(file) {
  const read = () => {
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  };
  const write = (data) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
    renameSync(`${file}.tmp`, file);
  };
  const put = (id, value) => {
    const data = read();
    const tier = normalizeTier(value);
    if (tier) data[id] = tier;
    else if (id in data) delete data[id];
    else return;
    write(data);
  };
  const bestEffort = (fn) => {
    try {
      fn();
    } catch (e) {
      console.warn(`[context-tier] could not write ${file}: ${e.message}`);
    }
  };
  return {
    get: (id) => normalizeTier(read()[id]),
    set: put,
    delete: (id) => bestEffort(() => put(id, null)),
    copy: (fromId, toId) => bestEffort(() => put(toId, read()[fromId])),
  };
}

/**
 * Save a setting that only takes effect with a new Copilot process, and close the session's process: refusals come
 * back as { refused } before anything changes, so the window keeps the session as it is. Otherwise `save()` runs and
 * the session's process is closed ({ reopen: true }: the caller reopens it, which starts Copilot with the new
 * setting). A failed close calls `restore(prev)` and rethrows.
 * @param {{ prev: unknown, save: () => void, restore: (prev: unknown) => void,
 *           refusal: () => string | null, close: () => Promise<void> }} o
 */
export async function saveAndReopen({ prev, save, restore, refusal, close }) {
  const refused = refusal();
  if (refused) return { refused };
  save();
  try {
    await close();
  } catch (e) {
    restore(prev);
    throw e;
  }
  return { reopen: true };
}

/**
 * Switch a session's context window. With `live` (the open session's handle switches the tier): the override is
 * saved, then `live()` switches it and the session's config options come back as { configOptions }; no restart. A
 * failed save or switch comes back as { refused } with the override as it was (a failed switch restores it). Without
 * `live` (the session is not open): saveAndReopen, where a failed close restores the previous override.
 * @param {{ sessionId: string, value: unknown, tiers: ReturnType<typeof createTierStore>,
 *           refusal: () => string | null, close: () => Promise<void>, live?: (() => Promise<unknown>) | null }} o
 */
export async function switchTier({ sessionId, value, tiers, refusal, close, live }) {
  if (!isContextChoice(value)) return { refused: `Unknown context window: ${value}` };
  if (live) {
    const refused = refusal();
    if (refused) return { refused };
    const prev = tiers.get(sessionId);
    const message = (e) => e?.message ?? String(e);
    try {
      tiers.set(sessionId, value);
    } catch (e) {
      return { refused: message(e) };
    }
    try {
      return { configOptions: await live() };
    } catch (e) {
      try {
        tiers.set(sessionId, prev ?? INHERIT);
      } catch (again) {
        console.error(`[context] could not restore the context window of ${sessionId}: ${message(again)}`);
      }
      return { refused: message(e) };
    }
  }
  return saveAndReopen({
    prev: tiers.get(sessionId),
    save: () => tiers.set(sessionId, value),
    restore: (prev) => tiers.set(sessionId, prev ?? INHERIT),
    refusal,
    close,
  });
}

/**
 * A model switch with the target's long context window (task 4.1: the answer "long_context" to a switch Copilot asked
 * to confirm, the handle's confirmModelSwitch). The session's stored tier is long_context while `run()` asks for it,
 * as for a live tier switch (switchTier: the handle's switches read the store), and goes back to what it was unless
 * `run()` answers `applied` with the long window (no `tierKept`: Copilot switched the model and kept another tier): a
 * refusal, a cancel, a new question, a Stop or a throw leave the session on its old tier.
 * A tier that cannot be stored asks nothing: the question is answered with `cancel()` (the model stays), and the
 * answer is { refused, configOptions? } with the options cancel() gave.
 * @param {{ sessionId: string, tiers: ReturnType<typeof createTierStore>, run: () => Promise<any>,
 *           cancel: () => Promise<any> }} o
 */
export async function longContextSwitch({ sessionId, tiers, run, cancel }) {
  const prev = tiers.get(sessionId);
  const message = (e) => e?.message ?? String(e);
  try {
    tiers.set(sessionId, "long_context");
  } catch (e) {
    const res = await cancel();
    return { refused: message(e), ...(Array.isArray(res?.configOptions) ? { configOptions: res.configOptions } : {}) };
  }
  const restore = () => {
    try {
      tiers.set(sessionId, prev ?? INHERIT);
    } catch (again) {
      console.error(`[context] could not restore the context window of ${sessionId}: ${message(again)}`);
    }
  };
  let res;
  try {
    res = await run();
  } catch (e) {
    restore();
    throw e;
  }
  if (!res?.applied || res.tierKept) restore();
  return res;
}
