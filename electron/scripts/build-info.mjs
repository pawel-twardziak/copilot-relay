// Run by `npm run dist` (predist): writes build-info.json next to main.mjs with the version (in CI the release
// workflow has set it from the tag), the commit and the build time, for the packaged app's Settings page.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gitInfo, makeBuildInfo, shortCommit } from "../build-info.mjs";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
const info = makeBuildInfo({ version, git: gitInfo(dir, undefined, ["package.json", "package-lock.json"]), date: new Date().toISOString() });
fs.writeFileSync(path.join(dir, "build-info.json"), JSON.stringify(info, null, 2) + "\n");
console.log(`build-info: ${info.version} ${shortCommit(info)} ${info.date}`);
