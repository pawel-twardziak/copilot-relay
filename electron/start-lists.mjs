// The lists of the New session dialog (design 2026-12-11-session-start-actions, section 2 `start:lists`): pure.
import { localLabel } from "./backend/sdk-local.mjs";

const isString = (v) => typeof v === "string" && v !== "";

/** A model the account may use: no policy, or an enabled one (the session's Model select leaves out the others). */
const enabled = (m) => m.policy?.state == null || m.policy.state === "enabled";

/**
 * @param {{ catalog?: object[] | null, discovery?: { models?: object[] } | null, localEnabled?: boolean,
 *           agentOption?: { options?: { value: string, name?: string }[] } | null, defaultModel?: string | null }} s
 *   `catalog`: client.listModels(); `discovery`: the last discovery state; `agentOption`: the agent config option of
 *   an open session in the asked folder; `defaultModel`: the model the dialog's "default" entry stands for, kept in
 *   the list even when its policy is not enabled (as the select keeps the model a session runs on).
 * @returns {{ models: { value: string, name: string, efforts: string[], local: boolean }[],
 *             agents: { value: string, name: string }[], defaultModel: string | null }}
 */
export function startLists({ catalog, discovery, localEnabled, agentOption, defaultModel } = {}) {
  const copilot = (Array.isArray(catalog) ? catalog : []).filter((m) => isString(m?.id));
  const models = copilot
    .filter((m) => enabled(m) || m.id === defaultModel)
    .map((m) => ({
      value: m.id,
      name: isString(m.name) ? m.name : m.id,
      efforts: (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []).filter(isString),
      local: false,
    }));
  if (localEnabled) {
    for (const m of Array.isArray(discovery?.models) ? discovery.models : []) {
      if (!isString(m?.id) || copilot.some((c) => c.id === m.id)) continue;
      models.push({ value: m.id, name: localLabel(isString(m.name) ? m.name : m.id), efforts: [], local: true });
    }
  }
  const seen = new Set();
  const agents = [];
  for (const o of agentOption?.options ?? []) {
    if (!isString(o?.value) || seen.has(o.value)) continue; // "" is Copilot's own default: the dialog has its own entry
    seen.add(o.value);
    agents.push({ value: o.value, name: isString(o.name) ? o.name : o.value });
  }
  return { models, agents, defaultModel: isString(defaultModel) ? defaultModel : null };
}
