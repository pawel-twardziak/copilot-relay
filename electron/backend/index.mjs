// The one backend of this build: how the app reaches Copilot (see docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// section 2). main.mjs talks to Copilot only through what createBackend returns and the session handles it gives out.
// From Phase 3 on it is the SDK backend; acp-backend.mjs stays in the tree until task 3.33 deletes it.
import { createSdkBackend, LOGIN_HINT } from "./sdk-backend.mjs";

export { LOGIN_HINT };

/** `deps`: see createSdkBackend. */
export function createBackend(deps) {
  return createSdkBackend(deps);
}
