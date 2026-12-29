// The Hooks section check (scripts/ui-check/checks.mjs, hooks-section): what hooks.discover answers. One hook of
// another file, its source a text that is markup, a warning and an error; for a repository the call fails.
export const MARKUP = "<img src=x onerror=window.__injected=1>";
export default {
  prompts: [],
  discoverHooks({ projectPaths = [] }) {
    if (projectPaths.length) throw new Error("no discovery here");
    return {
      hooks: [{ id: "1", hookType: "sessionStart", origin: "user", source: MARKUP, enabled: false }],
      warnings: ["a warning"],
      errors: ["an error"],
    };
  },
};
