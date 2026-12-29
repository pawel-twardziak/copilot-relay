// The queue that makes open sessions read changed hook files (design goal 4): a change marks the sessions of its scope,
// each one reloads at once when idle, otherwise when its turn ends; several changes during a turn make one reload, a
// change during a running reload one more. Every effect is injected (the sessions, their idleness, the reload, the
// report of a failure, the timers), so main wires it and the tests drive it.

/**
 * @param {object} deps
 * @param {() => { id: string, root: string | null | undefined }[]} deps.sessions the open sessions this app can reload;
 *   `root` null: in no repository, undefined: not known (yet), so every change may be its
 * @param {(id: string) => boolean} deps.idle
 * @param {(id: string) => Promise<void>} deps.reload
 * @param {(id: string, error: unknown) => void} deps.onFailed
 * @param {number} [deps.waitMs] how long `settled` waits, and how long a reload may take before it has failed
 * @param {(fn: () => void, ms: number) => unknown} [deps.setTimer]
 * @param {(handle: unknown) => void} [deps.clearTimer]
 */
export function createHookReloader({ sessions, idle, reload, onFailed, waitMs = 5000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  /** id → { due: a change not yet read, done: settles when the running reloads end (null when none runs), release,
   *  run: the token of the running reload, timer: its limit } */
  const entries = new Map();

  function pump(id) {
    const e = entries.get(id);
    if (!e || e.done || !e.due || !idle(id)) return;
    e.done = new Promise((resolve) => (e.release = resolve));
    run(id, e);
  }

  function run(id, e) {
    e.due = false;
    const token = (e.run = {});
    const end = (failed, error) => {
      // closed meanwhile, or the reload ran out of time before: the result is dropped
      if (entries.get(id) !== e || e.run !== token) return;
      clearTimer(e.timer);
      e.run = null;
      if (e.due && idle(id)) run(id, e);
      else {
        e.done = null;
        e.release();
      }
      if (failed) report(id, error); // last: the queue has moved on whatever it does
    };
    // a reload that never ends must not hold the queue
    e.timer = setTimer(() => end(true, new Error("The reload of the hooks timed out.")), waitMs);
    // the executor calls reload now, and makes a throw of it a rejection
    new Promise((resolve) => resolve(reload(id))).then(
      () => end(false),
      (error) => end(true, error),
    );
  }

  function report(id, error) {
    try {
      onFailed(id, error);
    } catch (e) {
      console.warn(`[hooks] the report of a failed reload: ${e?.message ?? e}`);
    }
  }

  function due(id) {
    if (!entries.has(id)) entries.set(id, { due: false, done: null, release: null, run: null, timer: null });
    entries.get(id).due = true;
    pump(id);
  }

  return {
    /** One session may have read the files before a change. */
    due,
    /** Hook files changed: `root` is the repository's git root, null for the user's hooks (every session). */
    changed(root) {
      for (const s of sessions()) {
        if (root !== null && s.root !== undefined && s.root !== root) continue;
        due(s.id);
      }
    },
    sessionIdle: pump,
    /** Resolves when the session's reloads have ended, at once when none runs or is due while it is idle; after
     *  `waitMs` at the latest. Never rejects. */
    settled(id) {
      pump(id);
      const done = entries.get(id)?.done;
      if (!done) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimer(resolve, waitMs);
        done.then(() => {
          clearTimer(timer);
          resolve();
        });
      });
    },
    closed(id) {
      const e = entries.get(id);
      entries.delete(id);
      if (!e?.done) return;
      clearTimer(e.timer);
      e.release();
    },
  };
}
