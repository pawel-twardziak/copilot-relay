// Writes rpc-paths.json: every method path of the installed @microsoft/copilot-sdk's client.rpc and session.rpc,
// with the wire name it sends, read from the SDK's own generated code (dist/generated/rpc.js). The fake SDK
// (scripted-sdk.mjs) offers exactly these paths, so code that calls a path the real SDK does not have fails on the
// double too. Run it after an SDK update: `node electron/test/fixtures/sdk/make-rpc-paths.mjs`; a test fails while
// the list was made from another version than the installed one.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkDir = path.join(here, "..", "..", "..", "node_modules", "@microsoft", "copilot-sdk");
const version = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8")).version;
const { createServerRpc, createSessionRpc } = await import(pathToFileURL(path.join(sdkDir, "dist", "generated", "rpc.js")).href);

/** path -> wire name, found by calling every function of the object with a connection that records the name. */
function paths(rpc) {
  const out = {};
  let last = null;
  const walk = (obj, prefix) => {
    for (const [key, value] of Object.entries(obj)) {
      const p = prefix ? `${prefix}.${key}` : key;
      if (typeof value === "function") {
        last = null;
        try {
          const r = value({});
          r?.catch?.(() => {});
        } catch {} // a method that checks its arguments first still names nothing: left out below
        if (last) out[p] = last;
      } else if (value && typeof value === "object") walk(value, p);
    }
  };
  const connection = { sendRequest: (name) => ((last = name), Promise.resolve({})), sendNotification() {}, onRequest() {}, onNotification() {} };
  walk(rpc(connection), "");
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

const list = {
  sdkVersion: version,
  server: paths((c) => createServerRpc(c)),
  session: paths((c) => createSessionRpc(c, "S")),
};
writeFileSync(path.join(here, "rpc-paths.json"), JSON.stringify(list, null, 2) + "\n");
console.log(`rpc-paths.json: SDK ${version}, ${Object.keys(list.server).length} server and ${Object.keys(list.session).length} session paths`);
