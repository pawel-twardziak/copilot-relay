// Tests for how the editor shows open conflicts (electron/editor/conflicts.mjs), as far as they need no page: where each
// block goes and which lines are marked as mine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { conflictDecorations } from "../editor/conflicts.mjs";
import { createState, handleOf } from "../editor/state.mjs";

/** The decorations of a text made of pieces: blocks [position, side, estimated height], the starts of my lines. */
function shown(pieces, { endNewline = true, then = null } = {}) {
  let state = createState({ base: { id: "b0", text: "" } });
  const target = {
    get state() {
      return state;
    },
    dispatch: (tr) => (state = tr.state),
  };
  handleOf(target).applyConflicts(pieces, endNewline, { id: "b1", text: "" });
  if (then) target.dispatch(state.update(then));
  const blocks = [];
  const lines = [];
  for (const at = conflictDecorations(state, () => {}).iter(); at.value; at.next()) {
    if (at.value.spec.block) blocks.push([at.from, at.value.spec.side, at.value.spec.widget.estimatedHeight]);
    else lines.push(at.from);
  }
  return { blocks, lines };
}
const places = (...args) => shown(...args).blocks.map(([from, side]) => [from, side]);

test("a block is above my lines, which are marked", () => {
  const { blocks, lines } = shown([{ text: "a\n" }, { mine: "M\nN\n", disk: "D\n" }, { text: "b\n" }, { mine: "P\n", disk: "" }]);
  assert.deepEqual(blocks.map(([from, side]) => [from, side]), [[2, -1], [8, -1]]);
  assert.deepEqual(lines, [2, 4, 8]);
});

test("my side deleted: above the line that follows, at the end of a text without a newline below its last line", () => {
  assert.deepEqual(places([{ text: "a\n" }, { mine: "", disk: "D\n" }, { text: "b\n" }]), [[2, -1]]);
  assert.deepEqual(places([{ text: "a\n" }, { mine: "", disk: "D\n" }]), [[2, -1]]);
  assert.deepEqual(places([{ text: "a\n" }, { mine: "", disk: "D\n" }], { endNewline: false }), [[1, 1]]);
  assert.deepEqual(places([{ mine: "", disk: "D\n" }]), [[0, -1]]);
});

test("a conflict that an edit moved into a line: the block is still between lines", () => {
  const pieces = [{ text: "ab\n" }, { mine: "M\n", disk: "D\n" }, { text: "c\n" }];
  assert.deepEqual(places(pieces, { then: { changes: { from: 1, to: 3 } } }), [[0, -1]]);
});

test("the height grows with the disk's lines up to where the block scrolls", () => {
  const height = (disk, mine = "M\n") => shown([{ mine, disk }, { text: "a\n" }]).blocks[0][2];
  const line = height("1\n2\n") - height("1\n");
  assert.ok(line > 0);
  assert.equal(height(""), height("1\n"), "deleted takes a line");
  assert.equal(height("1\n", ""), height("1\n") + line, "so does my deleted side");
  assert.equal(height("1\n".repeat(50)), height("1\n".repeat(5000)));
});
