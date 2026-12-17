// What build this is: the version, the commit and the build date, for the Settings page and the start of main.log
// (design 2026-12-17-build-info). `npm run dist` writes build-info.json next to this file (scripts/build-info.mjs);
// run from source there is none, and the same shape comes from package.json's version and the checkout's git.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** The commit checked out in `cwd` and whether the repository has changes, leaving out `ignore` (paths relative to
 *  `cwd`: a release build sets the version in package.json from the tag just before it builds); `commit: null`
 *  without git or outside a repository. */
export function gitInfo(cwd, run = execFileSync, ignore = []) {
  const git = (args) => String(run("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }));
  try {
    const commit = git(["rev-parse", "HEAD"]).trim();
    if (!commit) return { commit: null, dirty: false };
    return { commit, dirty: git(["status", "--porcelain", ...(ignore.length ? ["--", ":/", ...ignore.map((f) => `:(exclude)${f}`)] : [])]).trim() !== "" };
  } catch {
    return { commit: null, dirty: false };
  }
}

/** The info object: `{ version, commit, dirty, date, dev }` (commit the full SHA or null, date ISO-8601 UTC or null). */
export function makeBuildInfo({ version, git, date, dev = false }) {
  return { version, commit: git?.commit ?? null, dirty: !!git?.dirty, date: date ?? null, dev };
}

const isStrOrNull = (v) => v === null || typeof v === "string";

/** build-info.json in `dir` (a packaged app only: one left by a local `npm run dist` must not stand for a later run
 *  from source), or (run from source, missing, unreadable, not the right shape) the from-source info built from
 *  `version` and git. */
export function loadBuildInfo(dir, { version, packaged = true, read = fs.readFileSync, git = () => gitInfo(dir) }) {
  if (packaged) {
    try {
      const f = JSON.parse(read(path.join(dir, "build-info.json"), "utf8"));
      if (f && typeof f.version === "string" && f.version && isStrOrNull(f.commit ?? null) && isStrOrNull(f.date ?? null)) {
        return makeBuildInfo({ version: f.version, git: { commit: f.commit, dirty: f.dirty }, date: f.date });
      }
    } catch {
      // no file or not JSON: the fallback below
    }
  }
  return makeBuildInfo({ version, git: git(), date: null, dev: true });
}

/** The commit as people read it: 7 characters, `-dirty` with changes, `unknown` without one. */
export function shortCommit(info) {
  return info.commit ? info.commit.slice(0, 7) + (info.dirty ? "-dirty" : "") : "unknown";
}
