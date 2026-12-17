// Tests for build-info.mjs: the version, commit and build date the Settings page shows (design 2026-12-17-build-info).
import assert from "node:assert/strict";
import { test } from "node:test";
import { gitInfo, loadBuildInfo, makeBuildInfo, shortCommit } from "../build-info.mjs";

const fakeGit = (head, status) => (cmd, args) => {
  assert.equal(cmd, "git");
  return args[0] === "rev-parse" ? head : status;
};

test("gitInfo reads HEAD and dirty", () => {
  assert.deepEqual(gitInfo("/x", fakeGit("abc1234def\n", " M x\n")), { commit: "abc1234def", dirty: true });
  assert.deepEqual(gitInfo("/x", fakeGit("abc1234def\n", "")), { commit: "abc1234def", dirty: false });
});

test("gitInfo returns null commit when git fails", () => {
  const run = () => {
    throw new Error("spawn git ENOENT");
  };
  assert.deepEqual(gitInfo("/x", run), { commit: null, dirty: false });
});

test("makeBuildInfo has the full shape", () => {
  assert.deepEqual(makeBuildInfo({ version: "1.2.3", git: { commit: "abc", dirty: true }, date: "D" }), {
    version: "1.2.3",
    commit: "abc",
    dirty: true,
    date: "D",
    dev: false,
  });
});

test("loadBuildInfo uses the file", () => {
  const file = { version: "0.48.0", commit: "abc", dirty: false, date: "2026-12-17T14:08:00.000Z" };
  const info = loadBuildInfo("/app", {
    version: "0.1.0",
    read: (p) => {
      assert.match(p, /build-info\.json$/);
      return JSON.stringify(file);
    },
    git: () => assert.fail("git is not read when the file is good"),
  });
  assert.deepEqual(info, { ...file, dev: false });
});

test("loadBuildInfo falls back on a bad file", () => {
  const fallback = { version: "0.1.0", commit: "abc", dirty: false, date: null, dev: true };
  const reads = [
    () => {
      throw Object.assign(new Error("no file"), { code: "ENOENT" });
    },
    () => "not json",
    () => '{"commit":5}',
    () => "null",
    () => '{"version":"0.48.0","commit":"abc","date":5}',
  ];
  for (const read of reads) {
    assert.deepEqual(loadBuildInfo("/app", { version: "0.1.0", read, git: () => ({ commit: "abc", dirty: false }) }), fallback);
  }
});

test("shortCommit", () => {
  assert.equal(shortCommit({ commit: "abcdef123456", dirty: false }), "abcdef1");
  assert.equal(shortCommit({ commit: "abcdef123456", dirty: true }), "abcdef1-dirty");
  assert.equal(shortCommit({ commit: null, dirty: false }), "unknown");
});

test("gitInfo leaves the given files out of the dirty check, over the whole repository", () => {
  const calls = [];
  const run = (cmd, args) => {
    calls.push(args);
    return args[0] === "rev-parse" ? "abc\n" : "";
  };
  assert.deepEqual(gitInfo("/x", run, ["package.json", "package-lock.json"]), { commit: "abc", dirty: false });
  assert.deepEqual(calls[1], ["status", "--porcelain", "--", ":/", ":(exclude)package.json", ":(exclude)package-lock.json"]);
});

test("loadBuildInfo run from source ignores a leftover build-info.json", () => {
  let reads = 0;
  const file = '{"version":"0.48.0","commit":"old","dirty":false,"date":"2026-12-01T00:00:00.000Z"}';
  const info = loadBuildInfo("/app", {
    version: "0.1.0",
    packaged: false,
    read: () => (reads++, file),
    git: () => ({ commit: "abc", dirty: true }),
  });
  assert.deepEqual(info, { version: "0.1.0", commit: "abc", dirty: true, date: null, dev: true });
  assert.equal(reads, 0);
});
