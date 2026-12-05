// Local models on the SDK path (docs/superpowers/specs/2026-12-05-ollama-local-models-design.md, sections 3 and 5.2).
// The Copilot runtime has a built-in Ollama adapter. Per session this module asks it which tool-capable models are
// installed and registers them in the session (providers.getCatalog, providers.discover, providers.models.list,
// providers.models.prepareConfiguration, provider.add). The rpc is a session's `session.rpc`, injected, so the
// module is tested with a fake. The calls are experimental in the SDK types: the whole chain has one deadline, and
// any error, an unknown method (an older CLI) or a timeout ends it with one warning. Nothing here throws.

/** The deadline of the whole chain, in ms. */
export const LOCAL_CHAIN_MS = 3000;

// the runtime's selection ids of models of the Ollama adapter: "ollama-http-127.0.0.1-11434/gemma4:12b"
const LOCAL_ID = /^ollama-[^/]+\/.+/;

/** True when `id` is the selection id of a local Ollama model. */
export function isLocalModelId(id) {
  return typeof id === "string" && LOCAL_ID.test(id);
}

/** The name a local model has in the Model select. */
export function localLabel(name) {
  return `${name} (local, free)`;
}

/** The name of a held session's pinned model that its list does not have (Ollama down, model removed; design 5.2). */
export function unavailableLabel(name) {
  return `${name} (local, not available)`;
}

/** How often a session held for its local model looks for it again while a turn waits (design 5.2), in ms. */
export const LOCAL_RETRY_MS = 30000;

/** The model's name in a selection id, for a model the session's list does not have (Ollama down, model removed). */
export function localName(id) {
  return String(id).slice(String(id).indexOf("/") + 1);
}

/** The notice of a session held for its local model (design 5.2), once per hold. */
export function holdText(name) {
  return `The local model ${name} is not available: start Ollama, or pick another model.`;
}

class Deadline extends Error {}

/**
 * Runs the discovery chain.
 * @param {object} rpc a session's `session.rpc`
 * @param {{ timeoutMs?: number, warn?: (...args: unknown[]) => void }} [options]
 * @returns {Promise<{ found: boolean, models: { id: string, name: string, contextWindow: number | null, entry: object }[] }>}
 *   `found` is true when an Ollama instance answered, even with no tool-capable model.
 */
export async function discoverLocalModels(rpc, { timeoutMs = LOCAL_CHAIN_MS, warn = console.warn } = {}) {
  let found = false;
  let expired = false;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Deadline(`no answer within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  const chain = (async () => {
    const step = async (promise) => {
      const value = await promise;
      if (expired) throw new Deadline("late answer");
      return value;
    };
    const catalog = await step(rpc.providers.getCatalog());
    const adapter = (catalog?.providers ?? []).find((p) => p?.providerKind === "ollama");
    if (!adapter) return [];
    const discovered = await step(rpc.providers.discover({ adapterId: adapter.adapterId }));
    const instance = discovered?.outcome?.code === "success" ? discovered.instances?.[0] : undefined;
    if (!instance) return [];
    found = true;
    const listed = await step(rpc.providers.models.list({ instance: instance.reference }));
    const tools = (listed?.models ?? []).filter((m) => m?.capabilities?.supports?.toolCalls === true);
    const plans = [];
    for (const model of tools) plans.push({ model, plan: await step(rpc.providers.models.prepareConfiguration({ instance, model })) });
    const providers = [];
    const models = [];
    for (const { plan } of plans) {
      if (plan.providerDisposition !== "alreadyConfigured" && !providers.some((p) => p.name === plan.provider.name)) providers.push(plan.provider);
      if (plan.modelDisposition !== "alreadyConfigured") models.push(plan.model);
    }
    let added = [];
    if (providers.length || models.length) added = (await step(rpc.provider.add({ providers, models })))?.models ?? [];
    return plans.map(({ model, plan }) => {
      const entry =
        added.find((e) => e?.id === plan.selectionId) ??
        (plan.modelDisposition === "alreadyConfigured"
          ? { id: plan.selectionId, name: plan.model.name, capabilities: plan.model.capabilities, billing: { multiplier: 0 } }
          : { id: plan.selectionId, name: plan.model.name, billing: { multiplier: 0 } });
      const name = plan.model.name ?? model.name ?? model.id;
      const contextWindow = model.capabilities?.limits?.max_context_window_tokens ?? plan.model.maxContextWindowTokens ?? null;
      return { id: plan.selectionId, name, contextWindow, entry };
    });
  })();
  chain.catch(() => {}); // a chain that loses the race must not be an unhandled rejection
  try {
    const models = await Promise.race([chain, deadline]);
    return { found, models };
  } catch (err) {
    warn(`[sdk] local models: discovery ended (${err instanceof Error ? err.message : String(err)}); the session goes on with Copilot models only`);
    return { found, models: [] };
  } finally {
    clearTimeout(timer);
  }
}
