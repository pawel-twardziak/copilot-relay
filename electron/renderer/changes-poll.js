// The file browser's checks of its list against the disk: asks for the listed repositories' signature at an interval
// and reports when it differs from the list drawn. No DOM, no api: create() gets the question and the clock.
// Loaded as a classic <script> (sets globalThis.ChangesPoll) and via require() in tests.
"use strict";
(function () {
const PAUSE = 3000; // ms from the end of a check to the next one
const SLOW = 10; // a slower check stretches the pause to this many times its duration
const MAX_PAUSE = 60000; // also after a suspend during a check, which counts as its duration

/**
 * ask() resolves to the signature of this moment; onDifference() is called once for each new one; while canAsk() is
 * false nothing is asked. start() forgets the signature and plans a check; stop() ends everything; kick() checks now, or
 * right after the running check; seen(signature) is the list just drawn; forget(): it could not be drawn, so the next
 * answer differs again. Never two checks at once. An answer that comes after start, stop or seen is dropped: it may be
 * older than them.
 */
function create({ ask, onDifference, canAsk, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let on = false;
  let timer = null;
  let running = false;
  let again = false; // a check fell due while one ran
  let known = null;
  let epoch = 0; // start, stop and seen make the running check's answer void
  let asked = 0;

  const unplan = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const plan = (ms) => {
    unplan();
    timer = setTimer(() => {
      timer = null;
      check();
    }, ms);
  };

  async function check() {
    if (running) return void (again = true);
    if (!canAsk()) return plan(PAUSE);
    running = true;
    asked++;
    const mine = epoch;
    const since = now();
    let signature = null;
    try {
      signature = await ask();
    } catch {} // silent: the list reports its own errors, and the checks go on
    running = false;
    if (!on) return;
    if (mine === epoch && signature !== null && signature !== known) {
      known = signature;
      onDifference();
    }
    if (again) {
      again = false;
      unplan();
      return check();
    }
    if (timer === null) plan(Math.min(MAX_PAUSE, Math.max(PAUSE, SLOW * (now() - since)))); // else a start meanwhile planned one
  }

  return {
    start() {
      on = true;
      epoch++;
      known = null;
      plan(PAUSE);
    },
    stop() {
      on = again = false;
      epoch++;
      unplan();
    },
    kick() {
      if (!on) return;
      unplan();
      check();
    },
    seen(signature) {
      epoch++;
      known = signature;
    },
    forget() {
      known = null;
    },
    /** How many times ask() was called. */
    get asked() {
      return asked;
    },
  };
}

const ChangesPoll = { create };
globalThis.ChangesPoll = ChangesPoll;
if (typeof module !== "undefined") module.exports = ChangesPoll;
})();
