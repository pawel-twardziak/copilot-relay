// The one backend of this build: how the app reaches Copilot (see docs/superpowers/specs/2026-12-03-acp-to-sdk-design.md,
// section 2). main.mjs talks to Copilot only through what createBackend returns and the session handles it gives out.
import { createAcpBackend, LOGIN_HINT } from "./acp-backend.mjs";

export { LOGIN_HINT };

/** `deps`: see createAcpBackend. */
export function createBackend(deps) {
  return createAcpBackend(deps);
}
