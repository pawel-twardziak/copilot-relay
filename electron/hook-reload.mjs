// The queue that makes open sessions read changed hook files (design goal 4): a change marks the sessions of its scope,
// each one reloads at once when idle, otherwise when its turn ends; several changes during a turn make one reload, a
// change during a running reload one more. Every effect is injected (the sessions, their idleness, the reload, the
// report of a failure), so main wires it and the tests drive it.

/**
 * @param {object} deps
 * @param {() => { id: string, root: string }[]} deps.sessions the open sessions this app can reload
 * @param {(id: string) => boolean} deps.idle
 * @param {(id: string) => Promise<void>} deps.reload
 * @param {(id: string, error: unknown) => void} deps.onFailed
 * @param {number} [deps.waitMs] how long `settled` waits for a reload
 */
export function createHookReloader({ sessions, idle, reload, onFailed, waitMs = 5000 }) {
  /** id → { due: a change not yet read, done: settles when the running reloads end (null when none runs), release } */
  const entries = new Map();

  function pump(id) {
    const e = entries.get(id);
    if (!e || e.done || !e.due || !idle(id)) return;
    e.done = new Promise((resolve) => (e.release = resolve));
    run(id, e);
  }

  function run(id, e) {
    e.due = false;
    const end = (failed, error) => {
      if (entries.get(id) !== e) return; // closed meanwhile: the result is dropped
      if (failed) onFailed(id, error);
      if (e.due && idle(id)) return run(id, e);
      e.done = null;
      e.release();
    };
    // the executor calls reload now, and makes a throw of it a rejection
    new Promise((resolve) => resolve(reload(id))).then(
      () => end(false),
      (error) => end(true, error),
    );
  }

  return {
    /** Hook files changed: `root` is the repository's git root, null for the user's hooks (every session). */
    changed(root) {
      for (const s of sessions()) {
        if (root !== null && s.root !== root) continue;
        if (!entries.has(s.id)) entries.set(s.id, { due: false, done: null, release: null });
        entries.get(s.id).due = true;
        pump(s.id);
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
        const timer = setTimeout(resolve, waitMs);
        done.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    closed(id) {
      const e = entries.get(id);
      entries.delete(id);
      if (e?.done) e.release();
    },
  };
}
