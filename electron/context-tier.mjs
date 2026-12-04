// The context window tier of a session: Copilot's "default" (200k) or "long_context" (1M). Copilot only takes it as
// a start flag (`copilot --acp --context long_context`), so the app picks the flag per process: from the session's
// override if it has one, else from the Settings default. The window shows it as a synthetic "Context" select.
// Copilot 1.0.116+ also offers a context option of its own for supported models: the window never shows it (one
// select, which shows Copilot's live value when it differs), and a switch goes through it live when it can
// (nativeContextOption, nativeValueFor).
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

export function tierArgs(tier) {
  return tier === "long_context" ? ["--context", "long_context"] : [];
}

/** Copilot's own context option among its config options, or null. Its real id was not seen (only the changelog of
 *  1.0.116 tells it exists), so: first a select (not ours) with a long_context value; else one whose id, category
 *  or name says "context" and whose values tell both tiers apart. Anything else is left alone. */
export function nativeContextOption(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  const selects = configOptions.filter((o) => o?.id !== CONTEXT_OPTION_ID && o?.type === "select" && Array.isArray(o.options));
  const byValue = selects.find((o) => o.options.some((x) => x?.value === "long_context"));
  if (byValue) return byValue;
  return (
    selects.find((o) => {
      if (![o.id, o.category, o.name].some((t) => typeof t === "string" && /context/i.test(t))) return false;
      const short = nativeValueFor(o, "default");
      const long = nativeValueFor(o, "long_context");
      return short != null && long != null && short !== long;
    }) ?? null
  );
}

/** The tier to store when Copilot changed its own option by itself (before → after), or null: only a change of a
 *  tier it already had, to one that is not the session's effective tier already. */
export function followedTier(before, after, effective) {
  const was = nativeTierOf(nativeContextOption(before));
  const now = nativeTierOf(nativeContextOption(after));
  return was && now && now !== was && now !== effective ? now : null;
}

/** The tier Copilot's option is set to now, or null when its value is not one of the two. */
export function nativeTierOf(option) {
  if (option?.currentValue == null) return null;
  return TIERS.find((t) => nativeValueFor(option, t) === option.currentValue) ?? null;
}

/** The value of Copilot's option for a tier, or null when none can be told apart: the tier's own value first, then a
 *  value or name with 1M / long (long_context) or 200k / default without them (default). */
export function nativeValueFor(option, tier) {
  if (!option || !Array.isArray(option.options) || !normalizeTier(tier)) return null;
  const opts = option.options.filter((o) => typeof o?.value === "string");
  const exact = opts.find((o) => o.value === tier);
  if (exact) return exact.value;
  const text = (o) => `${o.value} ${o.name ?? ""}`;
  const long = (o) => /long|\b1\s?m\b/i.test(text(o));
  const match = tier === "long_context" ? opts.filter(long) : opts.filter((o) => !long(o) && /default|\b200\s?k\b/i.test(text(o)));
  return match.length === 1 ? match[0].value : null;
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

/** Copilot's config options plus the Context select (an earlier copy of it is replaced); Copilot's own context option
 *  is left out, so the window has one. `liveTier`: the tier the session's handle says Copilot runs with (the SDK
 *  handle's `liveTier`), for options that carry no context option of Copilot's own; that option wins when there is
 *  one (ACP). `liveSwitch`: as for contextOption. */
export function withContextOption(configOptions, override, globalDefault, liveTier = null, liveSwitch = false) {
  const native = nativeContextOption(configOptions);
  const own = Array.isArray(configOptions) ? configOptions.filter((o) => o?.id !== CONTEXT_OPTION_ID && o !== native) : [];
  const ours = contextOption(override, globalDefault, liveSwitch);
  // Copilot's live tier wins when it differs (a model change or Copilot itself reset it): the select shows the truth,
  // and picking the other tier again repairs it
  const live = nativeTierOf(native) ?? normalizeTier(liveTier);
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
 * Switch a session's context window. With `live` (Copilot's own option can take the new tier): the override is saved,
 * then `live()` sets the option and its config options come back as { configOptions }; no restart. A failed save or
 * set comes back as { refused } with the override as it was (a failed set restores it). Without `live`:
 * saveAndReopen, where a failed close restores the previous override.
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
