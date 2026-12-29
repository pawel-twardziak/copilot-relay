// The cache keeper's marker: an empty file `$COPILOT_HOME/copilot-relay/pings/<session id>` while a keeper turn of that
// session runs. The hooks the app writes compare its name with the `sessionId` they get and skip themselves
// (hook-prompt.mjs, hook-file.mjs). Nothing here throws: without a marker the keeper works as before, only the hooks run.
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const isId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);

/** `copilotHome` is asked at each call. */
export function createKeeperMarker({ copilotHome }) {
  const dir = () => path.join(copilotHome(), "copilot-relay", "pings");
  const safely = (what, fn) => {
    try {
      fn();
    } catch (e) {
      console.warn(`[cache-keeper] ${what}: ${e.message}`);
    }
  };
  const fileOf = (sessionId) => {
    if (!isId(sessionId)) throw new Error(`not a file name: ${JSON.stringify(sessionId)}`);
    return path.join(dir(), sessionId);
  };
  return {
    set(sessionId) {
      safely("the marker could not be written, hooks run in this turn", () => {
        const file = fileOf(sessionId);
        mkdirSync(dir(), { recursive: true });
        writeFileSync(file, "");
      });
    },
    clear(sessionId) {
      if (!isId(sessionId)) return; // it got no marker, and `set` said so
      safely("the marker could not be removed", () => rmSync(fileOf(sessionId), { force: true }));
    },
    /** The markers a crash left: they would switch the hooks of their sessions off for good. */
    clearAll() {
      safely("the old markers could not be removed", () => {
        // a link in place of the folder leads to files that are not the app's
        if (!lstatSync(dir(), { throwIfNoEntry: false })?.isDirectory()) return;
        for (const name of readdirSync(dir())) safely("an old marker could not be removed", () => rmSync(path.join(dir(), name), { force: true }));
      });
    },
  };
}
