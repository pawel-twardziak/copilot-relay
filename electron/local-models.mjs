// Main-side state of local Ollama models: the settings, the helper part of the prompt, the per-session pins and the
// last discovery result. No Electron imports.
import { isLocalModelId } from "./backend/sdk-local.mjs";
import { jsonFileMap } from "./json-file-map.mjs";

/** The localModels setting: on unless switched off; the helper model only as a selection id of a local model. */
export function normalizeLocalModels(v) {
  const helper = v?.helperModel;
  return {
    enabled: v?.enabled !== false,
    helperModel: typeof helper === "string" && helper !== "" && isLocalModelId(helper) ? helper : null,
  };
}

/** The prompt part that tells a session about the helper model; "" when local models are off or no helper is set. */
export function helperPart({ enabled, helperModel } = {}) {
  if (!enabled || !helperModel) return "";
  return `For a small, self-contained subtask (a search, a summary, a simple change), pass model "${helperModel}" to create_session: it runs on a local model and costs no premium requests, but it is slower and weaker. Keep hard or long work on your own model.`;
}

/** The local model a session is pinned to ({ [sessionId]: modelId }); `set` throws when the file can't be written,
 *  `copy` (a fork: the source's pin, or none) and `delete` only log. */
export function createPinStore(file) {
  const map = jsonFileMap(file, "local-pins");
  const put = (id, modelId) => {
    const data = map.read();
    if (typeof modelId === "string" && modelId !== "") data[id] = modelId;
    else if (id in data) delete data[id];
    else return;
    map.write(data);
  };
  return {
    get: (id) => (typeof map.read()[id] === "string" ? map.read()[id] : null),
    set: put,
    copy: (fromId, toId) => map.bestEffort(() => put(toId, map.read()[fromId] ?? null)),
    delete: (id) => map.bestEffort(() => put(id, null)),
  };
}

/** The last discovery result ({ at, found, models }) in a file; null when none is stored. */
export function createDiscoveryState(file) {
  const map = jsonFileMap(file, "local-discovery");
  return {
    get: () => {
      const d = map.read();
      return "at" in d && "found" in d && Array.isArray(d.models) ? d : null;
    },
    set: (result) => map.write(result),
  };
}
