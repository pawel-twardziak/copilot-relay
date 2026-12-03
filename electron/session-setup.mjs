// The setup of a session: its own prompt part and its own Copilot command, saved together so the session restarts
// once. A prompt change alone is applied live when the open session's handle can (the SDK backend: design 4.5).
import { normalizeCommand } from "./copilot-command.mjs";

/**
 * Save a session's own prompt and command and close its process (the caller reopens it). Refusals come back as
 * { refused } before anything changes: a prompt that is not text, a refused command, then the guards' `refusal()`.
 * Nothing changed: { unchanged: true }, nothing closed. A failed close restores both and rethrows; if saving the
 * second throws, the first is restored.
 * Only the prompt changed and `live` is given (the session is open): the prompt is saved and `live()` applies it to
 * the running session: { applied: true }, nothing closed. When it answers { reopen: true } (an ACP handle) or fails
 * (the failure is logged), the session restarts as for any other change: the restart passes the saved prompt.
 * @param {{ sessionId: string, own: unknown, command: unknown, prompts: ReturnType<typeof import("./session-prompts.mjs").createPromptStore>,
 *           commands: ReturnType<typeof import("./session-prompts.mjs").createPromptStore>,
 *           refusal: () => string | null, close: () => Promise<void>,
 *           live?: (() => Promise<{ applied?: true, reopen?: true }>) | null }} o
 */
export async function saveSetup({ sessionId, own, command, prompts, commands, refusal, close, live = null }) {
  if (typeof own !== "string") return { refused: "The session's prompt must be text." };
  const typed = normalizeCommand(command);
  if (typed.refused) return { refused: typed.refused };
  const refused = refusal();
  if (refused) return { refused };
  const prevOwn = prompts.get(sessionId);
  const prevCommand = commands.get(sessionId);
  if (own === prevOwn && typed.command === prevCommand) return { unchanged: true };
  prompts.set(sessionId, own);
  if (live && typed.command === prevCommand) {
    try {
      const res = await live();
      if (res?.applied) return { applied: true };
    } catch (e) {
      console.warn(`[setup] the prompt of ${sessionId} could not be changed live, the session restarts: ${e?.message ?? e}`);
    }
  }
  try {
    commands.set(sessionId, typed.command);
  } catch (e) {
    prompts.set(sessionId, prevOwn);
    throw e;
  }
  try {
    await close();
  } catch (e) {
    try {
      prompts.set(sessionId, prevOwn);
    } finally {
      commands.set(sessionId, prevCommand);
    }
    throw e;
  }
  return { reopen: true };
}
