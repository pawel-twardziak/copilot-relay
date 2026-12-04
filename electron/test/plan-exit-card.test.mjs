// Tests for renderer/plan-exit-card.js: the pure part of the card of a plan-mode exit request (design section 5.2),
// and the card's wiring in renderer/app.js, read from its text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decisionFor, planExitCard } from "../backend/sdk-plan-exit.mjs";

const require = createRequire(import.meta.url);
const PlanExitCard = require("../renderer/plan-exit-card.js");
const QuestionCard = require("../renderer/question-card.js");

const RUN = { summary: "- Create hello.txt", planContent: "# Plan\n\n1. Create it.", actions: ["autopilot", "interactive", "exit_only"], recommendedAction: "interactive" };

test("what the card shows: the summary, the plan, a button per offered action in order, the recommended one marked", () => {
  const v = PlanExitCard.view(RUN);
  assert.equal(v.summary, "- Create hello.txt");
  assert.equal(v.planContent, "# Plan\n\n1. Create it.");
  assert.deepEqual(v.buttons.map((b) => [b.action, b.label, b.recommended]), [
    ["autopilot", "Implement on Autopilot", false],
    ["interactive", "Implement in Agent mode", true],
    ["exit_only", "Leave plan mode only", false],
  ]);
  assert.ok(v.buttons.every((b) => typeof b.title === "string" && b.title.startsWith("Leave plan mode")));
  // the fleet action, and one this window has no words for, as it is named
  const other = PlanExitCard.view({ actions: ["autopilot_fleet", "later", "", 3, "later"], recommendedAction: "none" });
  assert.deepEqual(other.buttons.map((b) => [b.action, b.label, b.recommended]), [
    ["autopilot_fleet", "Implement on Autopilot, in parallel", false],
    ["later", "Approve: later", false],
  ]);
  // no action offered: one Approve; no payload: empty texts
  assert.deepEqual(PlanExitCard.view().buttons, [{ action: null, label: "Approve", title: "Leave plan mode", recommended: true }]);
  assert.equal(PlanExitCard.view().summary, "");
  assert.equal(PlanExitCard.view({ planContent: 7 }).planContent, "7");
});

test("decisions: an action's button approves with it; keep planning with words, or without; the lines of a done card", () => {
  assert.deepEqual(PlanExitCard.approval("interactive"), { approved: true, selectedAction: "interactive" });
  assert.deepEqual(PlanExitCard.approval(null), { approved: true });
  assert.equal(PlanExitCard.approvedLabel({ label: "Implement in Agent mode" }), "→ Implement in Agent mode");
  assert.deepEqual(PlanExitCard.keepPlanning("  add tests first \n"), { decision: { approved: false, feedback: "add tests first" }, label: "→ Keep planning with feedback: add tests first" });
  for (const blank of ["", "  ", null, undefined, 4]) assert.deepEqual(PlanExitCard.keepPlanning(blank), { decision: { approved: false }, label: "→ Keep planning" }, JSON.stringify(blank));
  // a long text on one line, cut as a question's answer
  const long = PlanExitCard.keepPlanning(`two\nlines ${"x".repeat(400)}`).label;
  assert.ok(long.startsWith("→ Keep planning with feedback: two lines x") && long.endsWith("…") && long.length === 202, long.length);
  // main's end of a card: the question card's words
  assert.equal(PlanExitCard.doneLabel("cancelled"), "→ cancelled");
  assert.equal(PlanExitCard.doneLabel("ended"), "→ no longer asked");
});

test("the card's decisions are decisions the backend takes, for the card main sent", () => {
  const card = planExitCard(RUN, { reqId: "r" });
  for (const b of PlanExitCard.view(card).buttons) assert.deepEqual(decisionFor(card, PlanExitCard.approval(b.action)), { approved: true, selectedAction: b.action });
  assert.deepEqual(decisionFor(card, PlanExitCard.keepPlanning(" more detail ").decision), { approved: false, feedback: "more detail" });
  assert.deepEqual(decisionFor(card, PlanExitCard.keepPlanning("").decision), { approved: false });
  const bare = planExitCard({ summary: "S", actions: [] }, { reqId: "r" });
  assert.deepEqual(decisionFor(bare, PlanExitCard.approval(PlanExitCard.view(bare).buttons[0].action)), { approved: true });
});

test("Esc: stops on the choices; in the feedback line clears its words, then goes back; nothing while an input method composes", () => {
  assert.equal(PlanExitCard.escapeAction({ feedbackOpen: false, fieldText: "", composing: false }), "stop");
  assert.equal(PlanExitCard.escapeAction({ feedbackOpen: true, fieldText: "add tests", composing: false }), "clear");
  assert.equal(PlanExitCard.escapeAction({ feedbackOpen: true, fieldText: "", composing: false }), "back");
  assert.equal(PlanExitCard.escapeAction({ feedbackOpen: true, fieldText: "add tests", composing: true }), "none");
  assert.equal(PlanExitCard.escapeAction({ feedbackOpen: false, fieldText: "", composing: true }), "none");
});

test("the focus rule is the question card's", () => {
  assert.equal(PlanExitCard.takesFocus, QuestionCard.takesFocus);
  assert.equal(PlanExitCard.takesFocus({ active: true, draft: "", focused: "composer" }), true);
  assert.equal(PlanExitCard.takesFocus({ active: true, draft: "draft", focused: "composer" }), false);
});

// ---- the card in app.js (no DOM harness: its wiring is read from the text, as question-card.test.mjs does)

const RENDERER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "renderer");
const appJs = readFileSync(path.join(RENDERER, "app.js"), "utf8").replace(/\r\n/g, "\n");
/** The text of a method of a class in app.js: from its first line to its closing brace at the same indentation. */
function method(start) {
  const at = appJs.indexOf(`\n  ${start}`);
  assert.notEqual(at, -1, `not found: ${start}`);
  const end = appJs.indexOf("\n  }\n", at);
  return appJs.slice(at, end + 4);
}
const card = () => method("planExit({ reqId, summary, planContent, actions, recommendedAction, toolCall }) {");

test("app.js: a plan card that goes unanswered cancels its request; main's end of it takes it away; an answer goes to main", () => {
  const p = card();
  // a Stop, the end of the turn, a mid-turn switch, a dead session: main still holds the request open
  assert.match(p, /card\._dismiss = \(label = "→ turn ended"\) => \{\n\s+if \(!settled\) api\.answerPlanExit\(this\.sessionId, reqId, null\)\.catch\(\(\) => \{\}\);/);
  assert.match(p, /card\._done = \(reason\) => finish\(PlanExitCard\.doneLabel\(reason\)\);/);
  assert.match(p, /card\._pending = \{ kind: "planExit", id: reqId \};\n\s+card\._reqId = reqId;/);
  assert.match(p, /taken = await api\.answerPlanExit\(this\.sessionId, reqId, decision\);/);
  assert.match(p, /onclick: \(\) => send\(PlanExitCard\.approval\(b\.action\), PlanExitCard\.approvedLabel\(b\)\)/);
  assert.match(p, /const keep = PlanExitCard\.keepPlanning\(field\?\.value\);\n\s+send\(keep\.decision, keep\.label\);/);
  assert.doesNotMatch(p, /answerPermission|answerQuestion/);
  assert.match(method("planExitDone({ reqId, reason }) {"), /for \(const card of \[\.\.\.this\.openCards\]\) if \(card\._pending\?\.kind === "planExit" && card\._reqId === reqId\) card\._done\?\.\(reason\);/);
});

test("app.js: the plan is the app's sanitized Markdown, everything else plain text", () => {
  const p = card();
  assert.match(p, /plan\.innerHTML = md\(v\.planContent\);/);
  assert.equal(p.match(/innerHTML/g).length, 1, "no other HTML");
  assert.match(p, /h\("b", \{\}, "Copilot wants to leave plan mode"\), v\.summary\.trim\(\) \? h\("div", \{ class: "plan-summary" \}, v\.summary\) : null/);
  // md() is DOMPurify over marked, as the agent's replies
  assert.match(appJs, /\nconst md = \(text, options\) => DOMPurify\.sanitize\(marked\.parse\(text \?\? ""\), /);
});

test("app.js: the card's focus and Esc", () => {
  const p = card();
  assert.match(p, /h\("div", \{ class: "perm plan-exit", tabindex: "-1" \},/);
  assert.match(p, /if \(PlanExitCard\.takesFocus\(\{ active: activeId === this\.sessionId, draft: this\.input\.value, focused \}\)\) card\.focus\(\{ preventScroll: !this\.follow \}\);/);
  assert.doesNotMatch(p, /choices\[\d\]\)?\??\.focus/, "never a button a stray key would press");
  assert.match(
    p,
    /const act = PlanExitCard\.escapeAction\(\{ feedbackOpen: Boolean\(field\), fieldText: field && ev\.target === field \? field\.value : "", composing: ev\.isComposing \}\);\n\s+if \(act === "none"\) return;\n\s+ev\.preventDefault\(\);\n\s+if \(act === "clear"\) \{\n\s+ev\.stopPropagation\(\);\n\s+field\.value = "";\n\s+\} else if \(act === "back"\) \{\n\s+ev\.stopPropagation\(\);\n\s+back\(\);\n\s+\} else if \(this\.busy\) this\.cancel\(\);/,
  );
  // the feedback line takes the focus when it opens, Back gives it to its button
  assert.match(p, /opts\.replaceChildren\(field, h\("button", \{ onclick: submit \}, "Keep planning"\), h\("button", \{ onclick: back \}, "Back"\)\);\n\s+field\.focus\(\);/);
  assert.match(p, /opts\.replaceChildren\(\.\.\.choices, keepBtn\);\n\s+keepBtn\.focus\(\);/);
  // a card that closes with the focus in it gives it back to the composer of the session shown
  assert.match(p, /const hadFocus = card\.contains\(document\.activeElement\);[^\n]*\n(?:.*\n){1,4}\s+if \(hadFocus && activeId === this\.sessionId && !this\.dead\) this\.input\.focus\(\);\n\s+\};/);
});

test("app.js and the page: the card's script is loaded after the question card's and before app.js", () => {
  const html = readFileSync(path.join(RENDERER, "index.html"), "utf8");
  const at = (name) => html.indexOf(`<script src="${name}"></script>`);
  assert.ok(at("question-card.js") !== -1 && at("question-card.js") < at("plan-exit-card.js") && at("plan-exit-card.js") < at("app.js"));
});
