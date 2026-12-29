// The settings:set payload applied to the stored settings: Settings saves one key at a time, as it changes, so a key
// that is not sent keeps what is stored. Pure: main reads and writes the file.
import { normalizePanelMode } from "./activity-panel.mjs";
import { normalizeKeeperSettings } from "./cache-keeper.mjs";
import { normalizeTier } from "./context-tier.mjs";
import { normalizeCommand } from "./copilot-command.mjs";
import { normalizeLocalModels } from "./local-models.mjs";
import { applyPromptSettings } from "./session-prompts.mjs";

const bool = (v) => v === true;

const NORMALIZE = {
  copilotCommand(value) {
    const typed = normalizeCommand(value);
    if (typed.refused) throw new Error(typed.refused);
    return typed.command;
  },
  relay: bool,
  contextTier: (v) => normalizeTier(v) ?? "default",
  queueMidTurn: bool,
  steerMidTurn: bool,
  approveFallback: bool,
  activityPanel: normalizePanelMode,
  brokerRepo: (v) => String(v ?? "").trim(),
  cacheKeeper: normalizeKeeperSettings,
  localModels: normalizeLocalModels,
};

/** The settings to store: `stored` with the sent keys normalized into it. Throws on a refused command (nothing of the
 *  patch is applied then); the prompt keys follow applyPromptSettings (null: back to the built-in text). */
export function applySettings(stored, patch) {
  const next = { ...stored };
  for (const [key, normalize] of Object.entries(NORMALIZE)) if (patch[key] !== undefined) next[key] = normalize(patch[key]);
  return applyPromptSettings(next, patch);
}
