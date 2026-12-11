// The scenario of the UI checks new-session-fields-start, new-session-effort-only, new-session-bad-effort and
// child-name-effort (scripts/ui-check/checks.mjs): like child-prompt-scenario.mjs (every prompt plays
// { relay: "prompt" }, each session in a folder gets its own id), and the account has two models with their own
// reasoning efforts. A new session runs on no named model until its first prompt (startupModel, as the real runtime:
// an effort set before it is refused with "send a prompt first"), then on m-a, the first one listed.
const model = (id, efforts, defaultEffort) => ({
  id,
  name: id,
  capabilities: { supports: { vision: true, reasoningEffort: true }, limits: { max_context_window_tokens: 200000 } },
  policy: { state: "enabled", terms: "" },
  supportedReasoningEfforts: efforts,
  defaultReasoningEffort: defaultEffort,
});

export default {
  uniqueIds: true,
  prompts: Array.from({ length: 100 }, () => [{ relay: "prompt" }]),
  configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "", options: [{ value: "m-a", name: "m-a" }, { value: "m-b", name: "m-b" }] }],
  startupModel: "m-a",
  models: [model("m-a", ["low", "medium", "high"], "medium"), model("m-b", ["low", "high"], "low")],
};
