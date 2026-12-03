// Kills a child process and its descendants. Its own module, Node built-ins only, because the broker (server.mjs)
// loads the runtime module that uses it and must not load the scheduler's dependencies (job-runner.mjs -> jobs.mjs
// -> croner).
import { spawn, spawnSync } from "node:child_process";

const isWin = process.platform === "win32";

// POSIX signals the process group. Windows has no groups: taskkill walks the tree from the leader, and only while the
// leader is alive (its PID could be reused afterwards). `sync` waits for taskkill, for when the app is quitting.
export function killTree(child, signal, sync = false) {
  if (child.pid == null) return;
  try {
    if (isWin) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const args = ["/pid", String(child.pid), "/T", "/F"];
      if (sync) spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true, timeout: 5000 });
      else spawn("taskkill", args, { stdio: "ignore", windowsHide: true }).on("error", () => {});
    } else {
      process.kill(-child.pid, signal);
    }
  } catch { /* already gone */ }
}
