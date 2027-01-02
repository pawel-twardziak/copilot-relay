// The open conflicts in the editor: above my lines, which are marked, a block with the disk's lines and the three choices.
// Bundled into the browser. The disk's lines reach the DOM only as textContent.
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { standField } from "./state.mjs";

// Heights in px at 100 %, the same in the theme below and in the estimate for a block that is not drawn. CodeMirror
// measures no margins: the room around the box is the block's padding.
const LINE = 18;
const HEAD = 30;
const AROUND = 4 + 2 + 6; // the block's padding, the box's border and the padding of its lines
const MAX_LINES = 12; // of the disk's at once: more scroll in the box, so that my lines stay near
const CHOICES = [["mine", "Mine"], ["disk", "Disk"], ["both", "Both"]];

const scaled = (px) => `calc(${px}px * var(--fp-scale, 1))`;

function element(tag, className, text = "") {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

/** One line of the box: whose side it is, and its text, or "deleted" for none. */
function sideOf(label, lines) {
  const side = element("div", "cm-conflict-side");
  const text = lines === null ? element("span", "cm-conflict-deleted", "deleted") : element("div", "cm-conflict-disk", lines);
  side.append(element("span", "cm-conflict-label", label), text);
  return side;
}

class ConflictBlock extends WidgetType {
  /** disk: the disk's lines, "" for none; mineDeleted: my side has none. choose(index, choice). */
  constructor({ index, total, disk, mineDeleted, choose }) {
    super();
    Object.assign(this, { index, total, disk, mineDeleted, choose });
  }

  eq(other) {
    return ["index", "total", "disk", "mineDeleted"].every((key) => this[key] === other[key]);
  }

  get estimatedHeight() {
    let lines = 1;
    for (let at = this.disk.indexOf("\n"); lines < MAX_LINES && at >= 0 && at < this.disk.length - 1; at = this.disk.indexOf("\n", at + 1)) lines++;
    return AROUND + HEAD + LINE * (lines + (this.mineDeleted ? 1 : 0));
  }

  // The editor's shortcuts also work from a button; the keys that press it or leave it are its own.
  ignoreEvent(e) {
    return !(e.type === "keydown" && (e.ctrlKey || e.metaKey) && !["Enter", " ", "Tab"].includes(e.key));
  }

  toDOM() {
    const name = `Conflict ${this.index + 1} of ${this.total}`;
    const block = element("div", "cm-conflict");
    block.dataset.index = this.index;
    block.setAttribute("role", "group");
    block.setAttribute("aria-label", name);
    const head = element("div", "cm-conflict-head");
    head.append(element("span", "cm-conflict-name", name));
    for (const [choice, text] of CHOICES) {
      const button = element("button", "", text);
      button.type = "button";
      button.setAttribute("aria-label", `${text}, ${name.toLowerCase()}`);
      button.addEventListener("mousedown", (e) => e.preventDefault()); // the focus stays in the text
      // not the second click of a double one: another block may have moved under the pointer
      button.addEventListener("click", (e) => e.detail > 1 || this.choose(this.index, choice));
      head.append(button);
    }
    const box = element("div", "cm-conflict-box");
    box.append(head, sideOf("on disk:", this.disk === "" ? null : this.disk.replace(/\n$/, "")));
    if (this.mineDeleted) box.append(sideOf("mine:", null));
    block.append(box);
    return block;
  }
}

const MY_LINE = Decoration.line({ class: "cm-conflict-mine" });

/** The blocks and the marks of my lines. A block is always between lines, also when an edit moved its conflict into one. */
export function conflictDecorations(state, choose) {
  const { conflicts } = state.field(standField);
  const ranges = [];
  conflicts.forEach(({ from, to, disk }, index) => {
    const line = state.doc.lineAt(from);
    const below = from > line.from && from === line.to; // my side begins after this line, which has no newline of its own
    const widget = new ConflictBlock({ index, total: conflicts.length, disk, mineDeleted: from === to, choose });
    ranges.push(Decoration.widget({ widget, block: true, side: below ? 1 : -1 }).range(below ? line.to : line.from));
    for (let at = from; at < to; ) {
      const mine = state.doc.lineAt(at);
      ranges.push(MY_LINE.range(mine.from));
      at = mine.to + 1;
    }
  });
  return Decoration.set(ranges, true);
}

const theme = EditorView.theme({
  // as wide as what the editor shows, whatever the length of its lines, and not moved by its sideways scrolling
  ".cm-conflict": { position: "sticky", left: "var(--cm-gutter-width, 0px)", width: "var(--cm-text-width, 100%)", padding: "2px 8px 2px 4px", whiteSpace: "normal", cursor: "default" },
  ".cm-conflict-box": { border: "1px solid var(--muted)", borderRadius: "6px", backgroundColor: "var(--panel)", overflow: "hidden" },
  ".cm-conflict-head": { display: "flex", alignItems: "center", gap: scaled(6), height: scaled(HEAD), padding: `0 ${scaled(6)} 0 ${scaled(8)}`, fontFamily: "system-ui, sans-serif", fontSize: scaled(12), color: "var(--text)" },
  ".cm-conflict-name": { flex: "1", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: "600" },
  ".cm-conflict-head button": { flex: "none", padding: `0 ${scaled(9)}`, lineHeight: scaled(20) },
  ".cm-conflict-head button:focus-visible": { outline: "2px solid var(--accent)", outlineOffset: "1px" },
  ".cm-conflict-side": { display: "flex", gap: "1ch", padding: `0 ${scaled(8)}` },
  ".cm-conflict-side:last-child": { paddingBottom: "6px" },
  ".cm-conflict-label": { flex: "none", color: "var(--muted)" },
  ".cm-conflict-deleted": { color: "var(--muted)", fontStyle: "italic" },
  ".cm-conflict-disk": { flex: "1", minWidth: 0, minHeight: scaled(LINE), maxHeight: scaled(LINE * MAX_LINES), overflow: "auto", whiteSpace: "pre", tabSize: "4" },
  ".cm-conflict-mine, .cm-conflict-mine.cm-activeLine": { backgroundColor: "rgba(210, 153, 34, .18)", boxShadow: "inset 3px 0 var(--warn)" },
});

// What the block's place needs to know of the layout, which changes with the text size and with the number of lines.
const layout = {
  read: (view) => {
    const gutter = view.dom.querySelector(".cm-gutters")?.offsetWidth ?? 0;
    return { gutter, text: view.scrollDOM.clientWidth - gutter };
  },
  write: ({ gutter, text }, view) => {
    view.dom.style.setProperty("--cm-gutter-width", `${gutter}px`);
    view.dom.style.setProperty("--cm-text-width", `${text}px`);
  },
};

/** choose(index, choice): a button of the block of the conflict at this index of facts().conflicts. */
export const conflictBlocks = (choose) => [
  EditorView.decorations.compute([standField], (state) => conflictDecorations(state, choose)),
  EditorView.updateListener.of((update) => update.geometryChanged && update.view.requestMeasure(layout)),
  theme,
];

/** How far the block of a conflict reaches above my lines, in px of this view. */
export function blockHeight(view, index) {
  const { conflicts } = view.state.field(standField);
  const { from, to, disk } = conflicts[index];
  return new ConflictBlock({ index, total: conflicts.length, disk, mineDeleted: from === to }).estimatedHeight * (view.defaultLineHeight / LINE);
}
