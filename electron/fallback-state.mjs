// Which sessions' current agent has no relay tools (so the app forwards their replies): stored per session as
// { noRelay: true, agent, at }; a session that has the tools has no entry. No Electron imports.
import { jsonFileMap } from "./json-file-map.mjs";

const wellFormed = (v) =>
  v && typeof v === "object" && v.noRelay === true && typeof v.agent === "string" && typeof v.at === "number";

/** Per-session "no relay tools" marks in a small JSON file. A failed write is logged once and never thrown. */
export function createFallbackState(file, { now = Date.now } = {}) {
  const { read, write } = jsonFileMap(file, "fallback-state");
  let warned = false;
  // true when the file was written
  const save = (data) => {
    try {
      write(data);
      return true;
    } catch (e) {
      if (!warned) console.warn(`[fallback-state] could not write ${file}: ${e.message}`);
      warned = true;
      return false;
    }
  };
  const get = (id) => {
    const v = read()[id];
    return wellFormed(v) ? { noRelay: true, agent: v.agent, at: v.at } : null;
  };
  // Puts `entry` (or no entry, for null) under `id`; true when that changed the stored state (false when the write failed).
  const put = (id, entry) => {
    const data = read();
    const old = wellFormed(data[id]) ? data[id] : null;
    if (!entry) {
      if (!(id in data)) return false;
      delete data[id];
    } else {
      if (old && old.agent === entry.agent) return false;
      data[id] = entry;
    }
    return save(data);
  };
  return {
    get,
    set: (id, { noRelay, agent }) => put(id, noRelay === true ? { noRelay: true, agent, at: now() } : null),
    delete: (id) => void put(id, null),
    copy: (fromId, toId) => void put(toId, get(fromId)),
    all: () => Object.fromEntries(Object.entries(read()).filter(([, v]) => wellFormed(v))),
  };
}
