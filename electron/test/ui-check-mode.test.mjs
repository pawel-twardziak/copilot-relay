// COPILOT_RELAY_UI_CHECK (set by scripts/ui-check/driver.mjs on Windows): the UI checks run on the user's own
// desktop, so in a check run the window stays off the screen and inactive and no notification is shown. main.mjs
// cannot be loaded in a test, so these checks read its text: the variable is read only behind !app.isPackaged, the
// window takes the check-run options behind that value (and no option after them takes one back), and every
// notification is made by the one function that drops it in a check run, whose null every caller checks. The last
// test feeds the check main.mjs texts that go around it.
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

const isQuote = (c) => c === '"' || c === "'" || c === "`";

/** The index of the quote that closes the one at src[open] (a template's ${…} is read as part of the string). */
function closingQuote(src, open) {
  let i = open + 1;
  for (; i < src.length && src[i] !== src[open]; i++) if (src[i] === "\\") i++;
  return i;
}

/** The index just past the bracket that closes the one at src[open] ("(", "[" or "{"), string literals skipped; -1 if
 *  it is not closed. */
function closing(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (isQuote(c)) i = closingQuote(src, i);
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && --depth === 0) return i + 1;
  }
  return -1;
}

/** The entries of an object literal's text ("{ a: 1, ...b, c: { d } }"), trimmed: split at its own commas. */
function entriesOf(literal) {
  const inner = literal.trim().slice(1, -1);
  const out = [];
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (isQuote(c)) i = closingQuote(inner, i);
    else if ("([{".includes(c)) {
      const end = closing(inner, i);
      if (end < 0) break; // not closed: the rest is one entry
      i = end - 1;
    } else if (c === ",") {
      out.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(inner.slice(start).trim());
  return out.filter(Boolean);
}

/** The text of the object literal that starts at the first "{" at or after from, or null. */
function literalAt(code, from) {
  const open = code.indexOf("{", from);
  const end = open < 0 ? -1 : closing(code, open);
  return end < 0 ? null : code.slice(open, end);
}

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

  // the check-run window options: hidden until showInactive, never focusable, no taskbar button, and at least 10000
  // DIPs left of and above the main screen's corner (off every screen of an ordinary layout)
  const decl = [...code.matchAll(/^const (\w+) = (\{[^}]*\});$/gm)].find((m) => /\bskipTaskbar:/.test(m[2]));
  const options = decl && Object.fromEntries(entriesOf(decl[2]).map((e) => /^(\w+):\s*([\s\S]*)$/.exec(e)?.slice(1) ?? [e, null]));
  const offScreen = (v) => /^-\d+$/.test(v ?? "") && Number(v) <= -10000;
  if (!options || options.show !== "false" || options.focusable !== "false" || options.skipTaskbar !== "true") out.push("no window options with show: false, focusable: false and skipTaskbar: true");
  else if (!offScreen(options.x) || !offScreen(options.y)) out.push("the check-run window is not placed at x and y of -10000 or less");

  // the BrowserWindow takes them last (an option after the spread would win over it), and its page the unthrottled
  // timers last
  const made = code.indexOf("new BrowserWindow(");
  const ctor = made < 0 ? null : literalAt(code, made);
  const windowOptions = ctor ? entriesOf(ctor) : [];
  const own = windowOptions.filter((e) => !/^webPreferences:/.test(e));
  if (!decl || !windowOptions.includes(`...(${name} ? ${decl[1]} : {})`)) out.push("the window does not take those options in a check run");
  else if (own.at(-1) !== `...(${name} ? ${decl[1]} : {})`) out.push("an option of the window comes after the check-run options and can undo them");
  const prefs = windowOptions.find((e) => /^webPreferences:/.test(e));
  const prefEntries = prefs ? entriesOf(prefs.replace(/^webPreferences:\s*/, "")) : [];
  if (!prefEntries.includes(`...(${name} ? { backgroundThrottling: false } : {})`)) out.push("the page is throttled in a check run");
  else if (prefEntries.at(-1) !== `...(${name} ? { backgroundThrottling: false } : {})`) out.push("a web preference comes after the unthrottled timers and can undo them");
  if (!code.includes(`if (${name}) win.showInactive();`)) out.push("the window is not shown inactive in a check run");

  // notifications: one maker, which returns null in a check run; every caller checks for that null
  const news = [...code.matchAll(/new Notification\(/g)].length;
  if (news !== 1) out.push(`new Notification( is written ${news} times, not once`);
  const maker = new RegExp(`^function notification\\((\\w+)\\) \\{\\n  if \\(${name}\\) \\{\\n(?:    .*\\n)*?    return null;\\n  \\}\\n  return Notification\\.isSupported\\(\\) \\? new Notification\\(\\1\\) : null;\\n\\}$`, "m");
  if (!maker.test(code)) out.push("new Notification is not made only by notification(), after its return for a check run");
  const lines = code.split("\n");
  lines.forEach((line, i) => {
    if (!/\bnotification\(/.test(line) || /^function notification\(/.test(line)) return;
    if (/\bnotification\(.*\)\?\./.test(line)) return; // notification(…)?.show()
    const kept = /^\s*const (\w+) = notification\(.*\);$/.exec(line);
    if (kept && new RegExp(`^\\s*if \\(!${kept[1]}\\) return;$`).test(lines[i + 1] ?? "")) return;
    out.push(`notification() is used without a check for its null (a check run): ${line.trim()}`);
  });
  return out;
}

test("main.mjs reads COPILOT_RELAY_UI_CHECK only in an unpackaged app; a check run keeps the window away and the notifications in the log", () => {
  assert.deepEqual(problems(main), []);
});

test("the check finds a main.mjs that goes around the check-run rules", () => {
  const good = [
    'const UI_CHECK = !app.isPackaged && process.env.COPILOT_RELAY_UI_CHECK === "1";',
    'if (UI_CHECK) app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");',
    "function startScheduler() {",
    "  scheduler = new JobScheduler({",
    "    onRunFinished: (run, job, notify) => {",
    "      if (!notify) return;",
    "      const n = notification({ title: `${job.name}`, body: run.summary });",
    "      if (!n) return;",
    "      jobNotifications.add(n);",
    '      n.on("close", () => jobNotifications.delete(n));',
    "      n.show();",
    "    },",
    "  });",
    "}",
    "const UI_CHECK_WINDOW = { show: false, x: -10000, y: -10000, focusable: false, skipTaskbar: true };",
    "function createWindow() {",
    "  win = new BrowserWindow({",
    "    width: 1280,",
    '    title: "Copilot Sessions, {not a brace}",',
    '    icon: path.join(here, "build", "icon.png"), // a comment, with { a brace',
    "    ...(UI_CHECK ? UI_CHECK_WINDOW : {}),",
    "    webPreferences: {",
    '      preload: path.join(here, "preload.cjs"),',
    "      sandbox: true,",
    "      ...(UI_CHECK ? { backgroundThrottling: false } : {}),",
    "    },",
    "  });",
    "  if (UI_CHECK) win.showInactive();",
    "}",
    "function notifyIfUnfocused(title, body) {",
    "  notification({ title, body })?.show();",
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
  assert.deepEqual(problems(good.replaceAll("\n", "\r\n")), [], "CRLF line ends");
  assert.deepEqual(problems(good.replace("x: -10000, y: -10000", "x: -20000, y: -32000")), [], "farther away");
  const bad = {
    "no guard": good.replace("!app.isPackaged && ", ""),
    "read twice": good + "\nconst other = process.env.COPILOT_RELAY_UI_CHECK;",
    "no switch": good.replace(/^if \(UI_CHECK\) app\.commandLine.*$/m, ""),
    "a focusable window": good.replace("focusable: false, ", ""),
    "on the screen": good.replace("x: -10000, y: -10000, ", ""),
    "x near the screen": good.replace("x: -10000", "x: -100"),
    "y near the screen": good.replace("y: -10000", "y: -9999"),
    "y on the screen": good.replace("y: -10000", "y: 10000"),
    "options not applied": good.replace("    ...(UI_CHECK ? UI_CHECK_WINDOW : {}),\n", ""),
    "an option after the check-run options": good.replace("    ...(UI_CHECK ? UI_CHECK_WINDOW : {}),\n", "    ...(UI_CHECK ? UI_CHECK_WINDOW : {}),\n    focusable: true,\n"),
    "an option after the web preferences": good.replace("backgroundThrottling: false } : {}),\n    },\n", "backgroundThrottling: false } : {}),\n    },\n    x: 0,\n"),
    "throttled": good.replace("{ backgroundThrottling: false }", "{}"),
    "throttled again": good.replace("      ...(UI_CHECK ? { backgroundThrottling: false } : {}),\n", "      ...(UI_CHECK ? { backgroundThrottling: false } : {}),\n      backgroundThrottling: true,\n"),
    "shown active": good.replace("win.showInactive()", "win.show()"),
    "a second notification": good + "\nnew Notification({ title, body }).show();",
    "no return in a check run": good.replace("    return null;\n", ""),
    "a job notification not checked for null": good.replace("      if (!n) return;\n", ""),
    "a notification shown without ?.": good.replace("notification({ title, body })?.show();", "notification({ title, body }).show();"),
  };
  for (const [what, src] of Object.entries(bad)) assert.notDeepEqual(problems(src), [], what);
});
