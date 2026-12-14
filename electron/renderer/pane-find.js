// The find bar of the changes browser (Ctrl+F): finds text in the pane you work in, the diff or the file. A FindBar with
// another search: the matches are offsets in the pane's text, and only those near the visible part become Range objects,
// so a large file (windowed: only the lines near the viewport are in the DOM) and thousands of matches stay cheap.
// What a pane shows is described by a "source" the renderer of that content puts on its node (node._find):
//   id          what is shown; a source with the same id is the same content read again
//   text        its searched text (a getter, read when the bar is open)
//   scroller    the element that scrolls it
//   locate(pos, end) -> [text node, offset] of a position of text, or null while it is not in the DOM
//   visible() -> [from, to]  the part of text to mark (a margin around the visible part, and in the DOM)
//   bring(pos)  optional: puts the line of a position into the DOM
//   inset()     optional: the width at the scroller's left that stays over the text (the line numbers)
//   acrossLines optional: a space in the query matches a line break too (rendered Markdown)
//   whole       optional: visible() is always all of text, so a scroll changes no mark
//   onRender    set by the bar, called by a source that replaced its DOM
// Loaded as a classic <script> (sets globalThis.PaneFind) after find-bar.js.
(() => {
  /** The text of the text nodes under root, and locate() over them. */
  function nodeText(root) {
    const nodes = [];
    let text = "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      nodes.push({ node: n, at: text.length });
      text += n.data;
    }
    return { text, locate: (pos, end) => (nodes.length ? FindBar.locate(nodes, pos, end) : null) };
  }

  /** Where each line of text starts. */
  function lineStarts(text) {
    const starts = [0];
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
    return starts;
  }

  /** The last index in the ascending `values` (read by at(i)) whose value is <= x; 0 for none. */
  function lastAtMost(n, at, x) {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (at(mid) <= x) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** The line (from 0) of position pos in the text whose lines start at `starts`. */
  const lineOf = (starts, pos) => lastAtMost(starts.length, (i) => starts[i], pos);

  const once = (make) => {
    let made = null;
    return () => (made ??= make());
  };

  const MARGIN = 600; // px above and below the visible part that are marked too

  /** The source of a rendered diff (DiffView.render): the text of its lines, without the numbers and the signs. */
  function diffSource(id, dv, scroller) {
    const rows = dv.children;
    const read = once(() => {
      const texts = Array.from(rows, (r) => (r.classList.contains("note") ? "" : r.querySelector(".dv-text").textContent));
      const text = texts.join("\n");
      return { text, starts: lineStarts(text) };
    });
    const rowAt = (y) => lastAtMost(rows.length, (i) => rows[i].offsetTop - dv.offsetTop, y);
    return {
      id,
      scroller,
      get text() {
        return read().text;
      },
      locate(pos) {
        const line = lineOf(read().starts, pos);
        const node = rows[line].querySelector(".dv-text").firstChild;
        return node && [node, pos - read().starts[line]];
      },
      visible() {
        const { text, starts } = read();
        const last = rowAt(scroller.scrollTop + scroller.clientHeight + MARGIN);
        return [starts[rowAt(scroller.scrollTop - MARGIN)], starts[last + 1] ?? text.length];
      },
    };
  }

  /** The source of a file's code with all its lines in the DOM, each lineHeight high. */
  function codeSource(id, code, scroller, gutter, lineHeight) {
    const read = once(() => {
      const t = nodeText(code);
      return { ...t, starts: lineStarts(t.text) };
    });
    return {
      id,
      scroller,
      inset: () => gutter.offsetWidth,
      get text() {
        return read().text;
      },
      locate: (pos, end) => read().locate(pos, end),
      visible() {
        const { text, starts } = read();
        const line = (y) => Math.max(0, Math.floor(y / lineHeight));
        const from = starts[line(scroller.scrollTop - MARGIN)] ?? text.length;
        return [from, starts[line(scroller.scrollTop + scroller.clientHeight + MARGIN) + 1] ?? text.length];
      },
    };
  }

  /** The source of the windowed file view. rendered() -> [first, last) are the lines in the one text node of `code`;
   *  bringLine(line) scrolls the line into view and renders there. */
  function windowedSource(id, lines, code, scroller, gutter, { rendered, bringLine }) {
    const read = once(() => {
      const text = lines.join("\n");
      return { text, starts: lineStarts(text) };
    });
    const range = () => {
      const { text, starts } = read();
      const [first, last] = rendered();
      return [starts[first] ?? text.length, last < starts.length ? starts[last] - 1 : text.length];
    };
    return {
      id,
      scroller,
      inset: () => gutter.offsetWidth,
      get text() {
        return read().text;
      },
      locate(pos) {
        const [from, to] = range();
        return code.firstChild && pos >= from && pos <= to ? [code.firstChild, pos - from] : null;
      },
      visible: range,
      bring: (pos) => bringLine(lineOf(read().starts, pos)),
    };
  }

  /** The source of rendered Markdown: all its matches are marked. */
  function markdownSource(id, box) {
    const read = once(() => nodeText(box));
    return {
      id,
      scroller: box,
      acrossLines: true,
      whole: true,
      get text() {
        return read().text;
      },
      locate: (pos, end) => read().locate(pos, end),
      visible: () => [0, read().text.length],
    };
  }

  class PaneFind extends FindBar {
    /** panes: the elements whose content is searched, watched for a new one; source() -> the source of the pane to
     *  search, or null (nothing to search there); label() its name for the input. */
    constructor(panes, { source, label, onClose }) {
      super(null, { onClose, names: ["pane-find-match", "pane-find-current"] });
      this.panes = panes;
      this.source = source;
      this.label = label;
      this.src = null;
      this.srcId = null;
      this.followed = false; // the current match is follow()'s: it may be out of view, not shown yet
      let queued = false;
      const later = () => {
        if (queued || !this.isOpen || this.src?.whole) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          this.mark();
        });
      };
      for (const p of panes) p.addEventListener("scroll", later, { capture: true, passive: true }); // it does not bubble
      this.sizes = new ResizeObserver(later);
      this.swaps = new MutationObserver(() => this.sync());
    }

    observe() {
      for (const p of this.panes) {
        this.sizes.observe(p);
        this.swaps.observe(p, { childList: true }); // a pane's content is always replaced as a whole
      }
    }

    unobserve() {
      this.sizes.disconnect();
      this.swaps.disconnect();
      if (this.src) this.src.onRender = null;
      this.src = this.srcId = null;
    }

    open(query) {
      this.input.placeholder = this.label();
      super.open(query);
    }

    /** Opens the bar with a file-search query at its hit { k, line, count } (null: the first match). The file may have
     *  changed since: with another count of matches and its k-th one on another line, the match nearest to the line is
     *  current. (With the same count the line says nothing: the pane may break lines where the search does not, at a
     *  lone CR.) */
    openAt(query, hit) {
      this.open(query);
      if (!hit || !this.matches.length) return;
      const starts = lineStarts(this.src.text);
      const line = (i) => lineOf(starts, this.matches[i].start) + 1;
      let best = Math.min(hit.k, this.matches.length - 1);
      if (this.matches.length !== hit.count && line(best) !== hit.line) {
        for (let i = 0; i < this.matches.length; i++) if (Math.abs(line(i) - hit.line) < Math.abs(line(best) - hit.line)) best = i;
      }
      this.select(best);
    }

    /** What is searched may have changed: the same content read again keeps the current match and the scroll position,
     *  another one (a file, a version, the other pane) goes to its first match. */
    sync() {
      if (!this.isOpen) return;
      this.input.placeholder = this.label();
      if (this.typeTimer) return; // the search about to run reads the source itself
      const src = this.source();
      if (src !== this.src) this.run(src != null && src.id === this.srcId);
    }

    /** You went to the other pane: it is searched, and stays where it is scrolled. The first match from its visible part
     *  on is current. */
    follow() {
      if (!this.isOpen) return;
      this.input.placeholder = this.label();
      if (this.typeTimer || this.source() === this.src) return;
      this.setNote(null);
      this.matches = this.search(this.input.value);
      this.current = this.firstInView();
      this.followed = true;
      this.paint();
    }

    /** The first step down after follow() goes to its match when that is out of view, not past it. */
    step(dir) {
      const unseen = this.followed && dir > 0 && this.matches.length > 0 && !this.inView();
      this.followed = false;
      if (unseen) this.reveal();
      else super.step(dir);
    }

    /** Whether the current match is in the visible part of its pane, top to bottom. */
    inView() {
      const r = this.rangeOf(this.matches[this.current])?.getBoundingClientRect();
      const box = this.src.scroller.getBoundingClientRect();
      return r != null && r.height > 0 && r.top >= box.top && r.bottom <= box.bottom;
    }

    /** The first match that is not above the visible part of its pane; the first of all when none is, -1 for no match. */
    firstInView() {
      const n = this.matches.length;
      if (!n) return -1;
      const [from, to] = this.src.visible();
      const { top } = this.src.scroller.getBoundingClientRect();
      const above = (m) => m.end <= from || (m.start < to && this.rangeOf(m)?.getBoundingClientRect().bottom <= top);
      let lo = 0;
      let hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (above(this.matches[mid])) lo = mid + 1;
        else hi = mid;
      }
      return lo % n;
    }

    search(query) {
      this.followed = false;
      const src = this.source();
      if (src !== this.src) {
        if (this.src) this.src.onRender = null;
        this.src = src;
        if (src) src.onRender = () => this.mark();
      }
      this.srcId = src?.id ?? null;
      return src && query.trim() ? FindText.findInText(src.text, query, { acrossLines: src.acrossLines }) : [];
    }

    countText() {
      const text = super.countText();
      return this.matches.length >= FindText.MATCH_LIMIT ? `${text}+` : text;
    }

    /** A match's Range; null while its line is not in the DOM. */
    rangeOf(m) {
      const from = this.src?.locate(m.start, false);
      const to = from && this.src.locate(m.end, true);
      if (!to) return null;
      const range = new Range();
      range.setStart(...from);
      range.setEnd(...to);
      return range;
    }

    /** The highlights of the matches in the part of the text the source wants marked. */
    mark() {
      this.all.clear();
      this.cur.clear();
      const n = this.matches.length;
      if (!this.src || !n) return;
      const [from, to] = this.src.visible();
      let i = lastAtMost(n, (j) => this.matches[j].start, from);
      if (this.matches[i].end <= from) i++;
      for (; i < n && this.matches[i].start < to; i++) {
        const range = this.rangeOf(this.matches[i]);
        if (!range) continue;
        this.all.add(range);
        if (i === this.current) this.cur.add(range);
      }
    }

    /** Scrolls the current match to the middle of its pane, and into view sideways in whatever scrolls it. */
    reveal() {
      const m = this.matches[this.current];
      if (!m) return;
      this.src.bring?.(m.start);
      const range = this.rangeOf(m);
      if (!range) return;
      const { scroller } = this.src;
      for (let p = range.startContainer.parentElement; p && p !== scroller; p = p.parentElement) if (p.tagName === "DETAILS") p.open = true;
      // rects are in screen px, scroll offsets and client widths in the element's own px: the text size (CSS zoom) between
      const r = range.getBoundingClientRect();
      const box = scroller.getBoundingClientRect();
      scroller.scrollTop += (r.top + r.height / 2 - (box.top + box.height / 2)) / scroller.currentCSSZoom;
      const GAP = 24;
      for (let p = range.startContainer.parentElement; p; p = p === scroller ? null : p.parentElement) {
        if (p.scrollWidth <= p.clientWidth) continue;
        const zoom = p.currentCSSZoom;
        const at = range.getBoundingClientRect();
        const edge = p.getBoundingClientRect().left;
        const left = edge + (p === scroller ? this.src.inset?.() ?? 0 : 0) * zoom;
        const right = edge + p.clientWidth * zoom;
        if (at.left < left) p.scrollLeft -= (left - at.left + GAP) / zoom;
        else if (at.right > right) p.scrollLeft += Math.min(at.right - right + GAP, at.left - left - GAP) / zoom; // the start stays in view
      }
      this.mark();
    }
  }

  Object.assign(PaneFind, { diffSource, codeSource, windowedSource, markdownSource });
  globalThis.PaneFind = PaneFind;
})();
