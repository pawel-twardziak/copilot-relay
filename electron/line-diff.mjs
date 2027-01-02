// Line diff of an edited file against the disk: which lines changed, and the same as unified diff text.
// Also bundled into the browser, so it imports nothing.

// An anchor may reveal new ones between its neighbours; anchors are not looked for deeper than this, which keeps
// their search linear in the number of lines per level and never quadratic.
const MAX_DEPTH = 64;
// The largest range (lines of a × lines of b) that is compared by its longest common subsequence; anchors are only
// looked for in bigger ones, as a moved line taken for an anchor would count the lines it passed as changed.
const LCS_MAX = 1_000_000;

/** The changed ranges that turn lines a into lines b, in order: [{ fromA, toA, fromB, toB }], half open. */
export function lineDiff(a, b) {
  const ranges = [];
  diffRange(a, b, 0, a.length, 0, b.length, 0, ranges);
  return ranges;
}

function diffRange(a, b, fromA, toA, fromB, toB, depth, ranges) {
  while (fromA < toA && fromB < toB && a[fromA] === b[fromB]) {
    fromA++;
    fromB++;
  }
  while (fromA < toA && fromB < toB && a[toA - 1] === b[toB - 1]) {
    toA--;
    toB--;
  }
  if (fromA === toA && fromB === toB) return;
  if ((toA - fromA) * (toB - fromB) <= LCS_MAX) {
    diffByLcs(a, b, fromA, toA, fromB, toB, ranges);
    return;
  }
  const found = depth < MAX_DEPTH ? anchors(a, b, fromA, toA, fromB, toB) : [];
  if (!found.length) {
    ranges.push({ fromA, toA, fromB, toB });
    return;
  }
  for (const [i, j] of found) {
    diffRange(a, b, fromA, i, fromB, j, depth + 1, ranges);
    fromA = i + 1;
    fromB = j + 1;
  }
  diffRange(a, b, fromA, toA, fromB, toB, depth + 1, ranges);
}

/**
 * A range of at most LCS_MAX: the lines of a longest common subsequence stay out of the ranges, so only what was
 * really added, removed or changed is in them. A bigger range would need too large a table; without anchors to split
 * it, it stays one range.
 */
function diffByLcs(a, b, fromA, toA, fromB, toB, ranges) {
  const n = toA - fromA;
  const m = toB - fromB;
  if (!n || !m) {
    ranges.push({ fromA, toA, fromB, toB });
    return;
  }
  // common[i * width + j]: the length of that subsequence for the lines from i of a and from j of b
  const width = m + 1;
  const common = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const at = i * width + j;
      common[at] = a[fromA + i] === b[fromB + j] ? common[at + width + 1] + 1 : Math.max(common[at + width], common[at + 1]);
    }
  }
  let i = 0;
  let j = 0;
  let open = null; // the range being walked through
  while (i < n || j < m) {
    if (i < n && j < m && a[fromA + i] === b[fromB + j]) {
      open = null;
      i++;
      j++;
      continue;
    }
    if (!open) ranges.push((open = { fromA: fromA + i, toA: fromA + i, fromB: fromB + j, toB: fromB + j }));
    if (j === m || (i < n && common[(i + 1) * width + j] >= common[i * width + j + 1])) open.toA = fromA + ++i;
    else open.toB = fromB + ++j;
  }
}

/** Patience anchors: of the lines that occur once in each range, the longest run in the same order, as [i, j]. */
function anchors(a, b, fromA, toA, fromB, toB) {
  const seen = new Map();
  for (let i = fromA; i < toA; i++) {
    const s = seen.get(a[i]);
    if (s) s.inA++;
    else seen.set(a[i], { inA: 1, inB: 0, i, j: 0 });
  }
  for (let j = fromB; j < toB; j++) {
    const s = seen.get(b[j]);
    if (!s) continue;
    s.inB++;
    s.j = j;
  }
  // longest increasing run of j (the map keeps the order of i): ends[n] is the lowest end of a run of length n + 1
  const ends = [];
  for (const s of seen.values()) {
    if (s.inA !== 1 || s.inB !== 1) continue;
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (ends[mid].j < s.j) low = mid + 1;
      else high = mid;
    }
    ends[low] = { i: s.i, j: s.j, before: ends[low - 1] };
  }
  const run = [];
  for (let n = ends.at(-1); n; n = n.before) run.push([n.i, n.j]);
  return run.reverse();
}

/** Unified diff text of lines a and b with `context` unchanged lines around each change; "" when they are equal. */
export function unified(a, b, context = 3) {
  const groups = []; // ranges whose context touches share a hunk
  for (const r of lineDiff(a, b)) {
    const group = groups.at(-1);
    if (group && r.fromA - group.at(-1).toA <= 2 * context) group.push(r);
    else groups.push([r]);
  }
  // an empty side is numbered by the line before it, as git does
  const side = (from, to) => `${to > from ? from + 1 : from},${to - from}`;
  let out = "";
  for (const group of groups) {
    const first = group[0];
    const last = group.at(-1);
    const fromA = Math.max(0, first.fromA - context);
    const toA = Math.min(a.length, last.toA + context);
    const fromB = first.fromB - (first.fromA - fromA);
    const toB = last.toB + (toA - last.toA);
    const lines = [`@@ -${side(fromA, toA)} +${side(fromB, toB)} @@`];
    let done = fromA;
    for (const r of group) {
      for (let i = done; i < r.fromA; i++) lines.push(` ${a[i]}`);
      for (let i = r.fromA; i < r.toA; i++) lines.push(`-${a[i]}`);
      for (let j = r.fromB; j < r.toB; j++) lines.push(`+${b[j]}`);
      done = r.toA;
    }
    for (let i = done; i < toA; i++) lines.push(` ${a[i]}`);
    out += `${lines.join("\n")}\n`;
  }
  return out;
}
