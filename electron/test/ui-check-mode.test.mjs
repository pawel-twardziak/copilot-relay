// COPILOT_RELAY_UI_CHECK (set by scripts/ui-check/driver.mjs on Windows): the UI checks run on the user's own
// desktop, so in a check run the window stays off the screen and inactive and no notification is shown. main.mjs
// cannot be loaded in a test, so these checks read its text: the variable is read only behind !app.isPackaged, the
// window takes the check-run options behind that value, and every notification is made by the one function that
// drops it in a check run. The last test feeds the check main.mjs texts that go around it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(path.join(ROOT, "main.mjs"), "utf8");

/** The code without its comments (whole comment lines and a trailing " // …"). */
const codeOf = (src) =>
  src
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/\s\/\/\s.*$/, ""))
    .join("\n");

/** What is wrong with a main.mjs text, as a list of reasons (empty: it keeps the rule). */
function problems(src) {
  const code = codeOf(src);
  const out = [];
  const reads = [...code.matchAll(/process\.env\.COPILOT_RELAY_UI_CHECK\b/g)].length;
  if (reads !== 1) out.push(`the variable is read ${reads} times, not once`);
  const guard = /^const (\w+) = !app\.isPackaged && process\.env\.COPILOT_RELAY_UI_CHECK === "1";$/m.exec(code);
  if (!guard) out.push('the variable is not read as `const <name> = !app.isPackaged && process.env.COPILOT_RELAY_UI_CHECK === "1";`');
  const name = guard?.[1] ?? "\\0";
  if (!code.includes(`if (${name}) app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");`)) out.push("the window off the screen stops being drawn in a check run");
  const options = new RegExp(`^const (\\w+) = \\{(?=[^}]*\\bshow: false\\b)(?=[^}]*\\bfocusable: false\\b)(?=[^}]*\\bskipTaskbar: true\\b)[^}]*\\};$`, "m").exec(code);
  if (!options) out.push("no window options with show: false, focusable: false and skipTaskbar: true");
  else if (!code.includes(`...(${name} ? ${options[1]} : {}),`)) out.push("the window does not take those options in a check run");
  if (!code.includes(`...(${name} ? { backgroundThrottling: false } : {}),`)) out.push("the page is throttled in a check run");
  if (!code.includes(`if (${name}) win.showInactive();`)) out.push("the window is not shown inactive in a check run");
  const made = [...code.matchAll(/new Notification\(/g)].length;
  if (made !== 1) out.push(`new Notification( is written ${made} times, not once`);
  const maker = new RegExp(`^function notification\\((\\w+)\\) \\{\\n  if \\(${name}\\) \\{\\n(?:    .*\\n)*?    return null;\\n  \\}\\n  return Notification\\.isSupported\\(\\) \\? new Notification\\(\\1\\) : null;\\n\\}$`, "m");
  if (!maker.test(code)) out.push("new Notification is not made only by notification(), after its return for a check run");
  return out;
}

test("main.mjs reads COPILOT_RELAY_UI_CHECK only in an unpackaged app; a check run keeps the window away and the notifications in the log", () => {
  assert.deepEqual(problems(main), []);
});

test("the check finds a main.mjs that goes around the check-run rules", () => {
  const good = [
    'const UI_CHECK = !app.isPackaged && process.env.COPILOT_RELAY_UI_CHECK === "1";',
    'if (UI_CHECK) app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");',
    "const UI_CHECK_WINDOW = { show: false, x: -10000, y: -10000, focusable: false, skipTaskbar: true };",
    "function createWindow() {",
    "  win = new BrowserWindow({",
    "    ...(UI_CHECK ? UI_CHECK_WINDOW : {}),",
    "    webPreferences: {",
    "      ...(UI_CHECK ? { backgroundThrottling: false } : {}),",
    "    },",
    "  });",
    "  if (UI_CHECK) win.showInactive();",
    "}",
    "function notification(options) {",
    "  if (UI_CHECK) {",
    "    console.info(`[ui-check] notification not shown: ${options.title}`);",
    "    return null;",
    "  }",
    "  return Notification.isSupported() ? new Notification(options) : null;",
    "}",
  ].join("\n");
  assert.deepEqual(problems(good), []);
  const bad = {
    "no guard": good.replace("!app.isPackaged && ", ""),
    "read twice": good + "\nconst other = process.env.COPILOT_RELAY_UI_CHECK;",
    "no switch": good.replace(/^if \(UI_CHECK\) app\.commandLine.*$/m, ""),
    "a focusable window": good.replace("focusable: false, ", ""),
    "options not applied": good.replace("    ...(UI_CHECK ? UI_CHECK_WINDOW : {}),\n", ""),
    "throttled": good.replace("{ backgroundThrottling: false }", "{}"),
    "shown active": good.replace("win.showInactive()", "win.show()"),
    "a second notification": good + "\nnew Notification({ title, body }).show();",
    "no return in a check run": good.replace("    return null;\n", ""),
  };
  for (const [what, src] of Object.entries(bad)) assert.notDeepEqual(problems(src), [], what);
});
