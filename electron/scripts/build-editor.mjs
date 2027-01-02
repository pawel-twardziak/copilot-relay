// Bundles the file editor (editor/, CodeMirror) for the page: renderer/vendor/editor.js, a classic script with the one
// global FileEditor, and the licences of what is in it. Neither is committed: `npm start` and `npm run dist` make them
// (prestart, predist), and so do the UI checks.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// The Chrome of the Electron in package.json (45). Its package does not say, and its binary may not be here yet.
const TARGET = "chrome156";

/** The licence texts of the packages that `inputs`, file paths from root, are in. Throws for a package without one. */
export function licenceTexts(root, inputs) {
  const packages = new Set(inputs.map((input) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(input)?.[0]).filter(Boolean));
  const texts = [...packages].sort().map((folder) => {
    const dir = path.resolve(root, folder);
    const { name, version } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const file = readdirSync(dir).find((entry) => /^licen[cs]e/i.test(entry));
    if (!file) throw new Error(`${name} has no licence file to ship with the editor`);
    return `${name} ${version}\n\n${readFileSync(path.join(dir, file), "utf8").trim()}\n`;
  });
  return texts.join(`\n${"-".repeat(80)}\n\n`);
}

const holds = (file, content) => existsSync(file) && readFileSync(file).equals(content);

// Parallel UI checks build into the folder that running apps read from: the same content is left alone (Windows
// refuses to replace an open file), and a new one is put in place whole.
function writeBuilt(file, content) {
  if (holds(file, content)) return;
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  try {
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    if (!holds(file, content)) throw err; // else another run was first
  }
}

/** outDir: absolute, or from electron/. */
export async function buildEditor({ outDir = "renderer/vendor" } = {}) {
  const dir = path.resolve(ROOT, outDir);
  const { outputFiles, metafile } = await build({
    absWorkingDir: ROOT,
    entryPoints: ["editor/index.mjs"],
    bundle: true,
    format: "iife",
    globalName: "FileEditor",
    minify: true,
    target: TARGET,
    legalComments: "none",
    metafile: true,
    write: false,
    outfile: path.join(dir, "editor.js"),
  });
  const licences = licenceTexts(ROOT, Object.keys(metafile.inputs));
  mkdirSync(dir, { recursive: true });
  writeBuilt(path.join(dir, "editor.js"), Buffer.from(outputFiles[0].contents));
  writeBuilt(path.join(dir, "editor.LICENSES.txt"), Buffer.from(licences));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await buildEditor();
