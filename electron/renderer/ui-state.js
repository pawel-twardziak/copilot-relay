// Pure helpers for the session list, chat zoom and images (no DOM).
// Loaded as a classic <script> (sets globalThis.UiState) and via require() in tests.
"use strict";

/** When a session was last used: its last message or tool call (main: last-activity.mjs), else Copilot's updatedAt,
 *  which also moves when the session is only opened or closed. */
const activityAt = (s) => s.lastActivityAt ?? s.updatedAt;
/** Sort key: an open view Copilot does not list yet (no dates: just created) counts as the newest. */
const time = (s) => (activityAt(s) == null ? Infinity : new Date(activityAt(s)).getTime() || 0);
/** A title's first line with text, "" when it has none (app.js's shortTitle shows the same line). */
const firstLine = (t) => String(t ?? "").split("\n").find((l) => l.trim()) ?? "";

/** Stored-state keys of the sidebar (collapsed / shown sets); the lower folder groups keep their bare cwd. */
const keys = {
  group: (section, cwd) => `\u0000${section}:${cwd}`,
  closedTop: (cwd) => `\u0000closed:pinned:${cwd}`,
  closedChildren: (id) => `\u0000closed-children:${id}`,
};
/** A folder's name: the last segment of its path (/ or \ separators, trailing ones ignored), the path itself when none. */
const folderName = (cwd) => String(cwd ?? "").split(/[\\/]+/).filter(Boolean).pop() ?? String(cwd ?? "");

/** Names compare case-insensitively and numerically (x9 before x10). */
const nameCmp = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

const NO_TREE = { parentOf: new Map(), childrenOf: new Map() };

/**
 * The sidebar's structure, built from session trees (a root and all its descendants by the links): a tree with a
 * pinned member goes to `pinned`, else one with an open member to `open`, else to the group of its root's folder.
 * Every row is listed once; every folder keeps its group, empty when its sessions are elsewhere (not while searching).
 * In the groups, trees (and the groups) are ordered by their newest member, children by the link's creation time; in
 * `pinned` and `open`, trees by their root's name and every session's children by name (nameOf(s): the name its row
 * shows, default the title's first line with text; equal names by id).
 * rows: the listed sessions plus open views Copilot does not list (unique ids). tree: a SessionTree.index result.
 * query: lower-cased filter text; a tree stays whole when any member matches, and while filtering every group and
 * every tree is shown expanded (the stored state is untouched).
 * folded: ids of sessions whose descendants are hidden (not while filtering); the folded row lists them in `hidden`.
 * shown: stored keys of the Closed subgroups the user expanded (collapsed otherwise, expanded while filtering).
 * Returns { pinned: SectionGroup[], open: SectionGroup[], groups: Group[], sectionKey },
 * SectionGroup = { key: keys.group(section, cwd), cwd, rows, count, collapsed }: the trees of one root folder in a
 * section, folders by name; Group = { key: cwd, cwd, rows, count, collapsed }; sectionKey: session id -> the key of
 * its section group; Row = { kind: "session", s, depth, showProject, hasChildren, folded, hidden } or, in section groups, a subgroup
 * header { kind: "sub", which: "open" | "closed", key (null for open), depth, count, collapsed, hidden }
 * (showProject: its folder is shown, when it differs from its root's;
 * hasChildren: it has child rows; hidden: the ids of its hidden descendants, depth-first, [] unless folded).
 * A group's count includes its hidden sessions.
 */
function listModel(rows, { pinned = new Set(), open = new Set(), collapsed = new Set(), folded = new Set(), shown = new Set(), query = "", tree = NO_TREE, nameOf = (s) => firstLine(s.title) } = {}) {
  const match = (s) => `${s.title ?? ""} ${s.cwd ?? ""} ${s.sessionId}`.toLowerCase().includes(query);
  const byId = new Map(rows.map((s) => [s.sessionId, s]));
  const done = new Set();
  const trees = [];
  const build = (rootId) => {
    const members = [];
    const emit = (id, depth) => {
      done.add(id);
      members.push({ s: byId.get(id), depth });
      for (const c of tree.childrenOf.get(id) ?? []) if (byId.has(c) && !done.has(c)) emit(c, depth + 1);
    };
    emit(rootId, 0);
    trees.push({ root: byId.get(rootId), members, latest: Math.max(...members.map(({ s }) => time(s))) });
  };
  const isRoot = (id) => {
    const p = tree.parentOf.get(id) ?? null;
    return p === null || p === id || !byId.has(p);
  };
  for (const s of rows) if (!done.has(s.sessionId) && isRoot(s.sessionId)) build(s.sessionId);
  for (const s of rows) if (!done.has(s.sessionId)) build(s.sessionId); // cycle members

  const top = [];
  const opened = [];
  const groups = new Map();
  for (const t of trees) {
    if (query && !t.members.some(({ s }) => match(s))) continue;
    const has = (set) => t.members.some(({ s }) => set.has(s.sessionId));
    if (has(pinned)) top.push(t);
    else if (has(open)) opened.push(t);
    else {
      if (!groups.has(t.root.cwd)) groups.set(t.root.cwd, []);
      groups.get(t.root.cwd).push(t);
    }
  }
  const byLatest = (a, b) => (b.latest > a.latest) - (b.latest < a.latest); // stable for equal (and both Infinity)
  // members are depth-first, so a member's descendants are the members right after it with a greater depth
  const treeRows = (t) => {
    const out = [];
    const m = t.members;
    for (let i = 0; i < m.length; ) {
      const { s, depth } = m[i];
      const hasChildren = (m[i + 1]?.depth ?? -1) > depth;
      const isFolded = hasChildren && !query && folded.has(s.sessionId);
      let end = i + 1;
      if (isFolded) while (end < m.length && m[end].depth > depth) end++;
      const hidden = m.slice(i + 1, end).map((x) => x.s.sessionId);
      out.push({ kind: "session", s, depth, showProject: s.cwd !== t.root.cwd, hasChildren, folded: isFolded, hidden });
      i = end;
    }
    return out;
  };
  const flatten = (list) => list.flatMap((t) => treeRows(t));
  const byName = (a, b) => nameCmp(nameOf(a), nameOf(b)) || (a.sessionId > b.sessionId) - (a.sessionId < b.sessionId);
  // a tree as nodes, each session's children by name (inTree also stops a cycle); ids: the descendants, depth-first;
  // isOpen: the node or any descendant is open; size: the sessions in its subtree
  const nodeTree = (t) => {
    const inTree = new Set(t.members.map(({ s }) => s.sessionId));
    const make = (s) => {
      inTree.delete(s.sessionId);
      const kids = (tree.childrenOf.get(s.sessionId) ?? []).filter((c) => inTree.has(c)).map((c) => byId.get(c));
      const nodes = [];
      for (const c of kids.sort(byName)) if (inTree.has(c.sessionId)) nodes.push(make(c));
      return {
        s,
        kids: nodes,
        ids: nodes.flatMap((n) => [n.s.sessionId, ...n.ids]),
        isOpen: open.has(s.sessionId) || nodes.some((n) => n.isOpen),
        size: 1 + nodes.reduce((n, k) => n + k.size, 0),
      };
    };
    return make(t.root);
  };
  // The rows of a section group's trees: open nodes first, then closed ones under a Closed header (collapsed unless
  // its key is shown; an Open header only when there is a Closed). Inside an open node the children split the same
  // way; a closed node's subtree is plain.
  const sectionRows = (cwd, list) => {
    const out = [];
    const sub = (which, key, depth, nodes, hidden) => ({
      kind: "sub",
      which,
      key,
      depth,
      count: nodes.reduce((n, x) => n + x.size, 0),
      collapsed: key !== null && !shown.has(key) && !query,
      hidden,
    });
    const emitNode = (n, depth, split) => {
      const isFolded = n.kids.length > 0 && !query && folded.has(n.s.sessionId);
      out.push({ kind: "session", s: n.s, depth, showProject: n.s.cwd !== cwd, hasChildren: n.kids.length > 0, folded: isFolded, hidden: isFolded ? n.ids : [] });
      if (isFolded) return;
      if (split && n.isOpen) emitList(n.kids, depth + 1, keys.closedChildren(n.s.sessionId));
      else for (const k of n.kids) emitNode(k, depth + 1, false);
    };
    const emitList = (nodes, depth, closedKey) => {
      const opened = nodes.filter((n) => n.isOpen);
      const closed = nodes.filter((n) => !n.isOpen);
      if (!closed.length) return nodes.forEach((n) => emitNode(n, depth, true));
      if (opened.length) {
        out.push(sub("open", null, depth, opened, []));
        for (const n of opened) emitNode(n, depth, true);
      }
      const head = sub("closed", closedKey, depth, closed, closed.flatMap((n) => [n.s.sessionId, ...n.ids]));
      out.push(head);
      if (!head.collapsed) for (const n of closed) emitNode(n, depth, false);
    };
    const roots = list.map(nodeTree).sort((a, b) => byName(a.s, b.s));
    emitList(roots, 0, keys.closedTop(cwd));
    return out;
  };
  // every folder keeps its group (its header and "+"), empty when all its sessions are in Pinned or Open in app,
  // in the place of its newest session; a search shows only the groups with matches
  const folderLatest = new Map();
  for (const s of rows) folderLatest.set(s.cwd, Math.max(folderLatest.get(s.cwd) ?? -Infinity, time(s)));
  if (!query) for (const cwd of folderLatest.keys()) if (!groups.has(cwd)) groups.set(cwd, []);
  const sectionKey = new Map();
  const sectionGroups = (section, list) => {
    const byCwd = new Map();
    for (const t of list) {
      if (!byCwd.has(t.root.cwd)) byCwd.set(t.root.cwd, []);
      byCwd.get(t.root.cwd).push(t);
    }
    const cmp = (a, b) => nameCmp(folderName(a), folderName(b)) || (a > b) - (a < b);
    return [...byCwd.keys()].sort(cmp).map((cwd) => {
      const trees = byCwd.get(cwd);
      const key = keys.group(section, cwd);
      for (const t of trees) for (const { s } of t.members) sectionKey.set(s.sessionId, key);
      return {
        key,
        cwd,
        rows: sectionRows(cwd, trees),
        count: trees.reduce((n, t) => n + t.members.length, 0),
        collapsed: collapsed.has(key) && !query,
      };
    });
  };
  const out = [...groups.entries()].map(([cwd, list]) => {
    const groupRows = flatten([...list].sort(byLatest));
    const count = list.reduce((n, t) => n + t.members.length, 0); // hidden (folded) sessions count too
    const latest = Math.max(folderLatest.get(cwd) ?? -Infinity, ...list.map((t) => t.latest));
    return { key: cwd, cwd, rows: groupRows, count, collapsed: collapsed.has(cwd) && !query, latest };
  });
  out.sort(byLatest);
  return { pinned: sectionGroups("pinned", top), open: sectionGroups("open", opened), groups: out.map(({ latest, ...g }) => g), sectionKey };
}

/** The markers of a folded row: how many hidden sessions are in each state (busy counts only a live one, as a row
 *  draws one dot), the sum of their held messages and how many are hidden.
 *  states: { busy, dead, attention, keeper, held }[], one per hidden session. */
function foldMarks(states) {
  const out = { attention: 0, busy: 0, dead: 0, keeper: 0, held: 0, noRelay: 0, forwards: 0, hidden: states.length };
  for (const x of states) {
    if (x.attention) out.attention++;
    if (x.dead) out.dead++;
    else if (x.busy) out.busy++;
    if (x.keeper) out.keeper++;
    out.held += x.held || 0;
    if (x.noRelay) out.noRelay++;
    out.forwards += x.forwards || 0;
  }
  return out;
}

// Text scale of the chat, and of the changes browser: Left Ctrl + wheel / + / - / 0
const CHAT_SCALE = { min: 0.7, max: 2, step: 0.1 };
/** dir: 1 bigger, -1 smaller, 0 back to 100 %. Rounded to one decimal so repeated steps don't drift. */
function stepScale(current, dir) {
  if (dir === 0) return 1;
  const base = Number.isFinite(current) ? current : 1;
  const next = Math.round((base + dir * CHAT_SCALE.step) * 10) / 10;
  return Math.min(CHAT_SCALE.max, Math.max(CHAT_SCALE.min, next));
}
/** A stored scale: a finite number clamped to the limits, anything else 100 %. */
const readScale = (value) => (Number.isFinite(value) ? Math.min(CHAT_SCALE.max, Math.max(CHAT_SCALE.min, value)) : 1);

// `@path` / `@"path with spaces"` mentions, the same syntax main.mjs attaches images from (MENTION_RE there)
const MENTION_RE = /(?:^|\s)@(?:"([^"]+)"|(\S+))/g;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
/** Image files mentioned in a prompt, in order, each once. */
function imageMentions(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(MENTION_RE)) {
    const raw = m[1] ?? m[2].replace(/[.,;:!?)]+$/, "");
    // URLs are not shown: a relay message must not make the app fetch something (file: URLs are local paths)
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^file:/i.test(raw) && !/^[a-z]:[\\/]/i.test(raw)) continue;
    if (IMAGE_EXT.test(raw) && !out.includes(raw)) out.push(raw);
  }
  return out;
}

/**
 * How the window shows an image source (a Markdown image of a reply or a plan): "inline" for a data: URL of a raster
 * type (shown as it is: nothing is fetched); "web" for an http(s) URL, which the window never loads (the URL could
 * carry data to its server, and the CSP allows data: images only): opened in the browser on a click; "file" for
 * anything else (main reads it, or refuses it: images:load).
 */
function imageSource(src) {
  const s = String(src ?? "").trim();
  if (/^data:image\/(png|jpeg|gif|webp)[;,]/i.test(s)) return "inline";
  if (/^https?:/i.test(s)) return "web";
  return "file";
}

// Image viewer: the image is drawn at translate(x, y) scale(scale), origin top-left, in stage coordinates
const VIEWER_ZOOM = { min: 0.1, max: 10 };
/** Scale that fits the image into the stage, never above 100 %. */
function fitScale(iw, ih, vw, vh) {
  if (!(iw > 0 && ih > 0)) return 1;
  return Math.min(1, vw / iw, vh / ih);
}
/** Zoom by `factor` around the stage point (cx, cy): the image point under it stays there. */
function zoomAt({ scale, x, y }, factor, cx, cy) {
  const next = Math.min(VIEWER_ZOOM.max, Math.max(VIEWER_ZOOM.min, scale * factor));
  if (next === scale) return { scale, x, y };
  const k = next / scale;
  return { scale: next, x: cx - (cx - x) * k, y: cy - (cy - y) * k };
}

/** False for a report the view has already taken (the broker redelivers until it is acknowledged). No id: always true. */
function acceptDelivery(seen, id) {
  if (id == null) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  return true;
}

// updates that belong to a running turn; the rest (commands, usage, title) can arrive at any time. The same list as
// TURN_CONTENT of electron/session-updates.mjs (test/session-updates.test.mjs compares them).
const TURN_UPDATES = new Set(["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

/**
 * When to acknowledge one delivered prompt to the broker: on its first turn update or its successful return,
 * whichever comes first, once. A prompt that fails before any update is not acknowledged and its id is forgotten,
 * so the broker's redelivery is accepted (see acceptDelivery).
 */
function deliveryAck(id, seen, ack) {
  let acked = false;
  const started = () => {
    if (acked) return;
    acked = true;
    ack(id);
  };
  return {
    update: (u) => TURN_UPDATES.has(u?.sessionUpdate) && started(),
    returned: started,
    failed: () => {
      if (!acked) seen.delete(id);
    },
  };
}

/** The side panel's geometry (activity panel): minimum width, the width the chat keeps, default width, the gap left
 *  beside the drawer when the panel overlays a narrow window. */
const PANEL = { min: 280, chatMin: 480, def: 420, drawerGap: 40 };

/** The changes tenant's geometry: min drawer width px, default share of the row, the widths (px) under which its
 *  file list folds and below which "both" view cannot stay, and the list column's width. */
const CHANGES = { min: 360, def: 0.55, listFoldAt: 640, bothMin: 720, list: 260 };

/** Below chatMin + min the panel overlays the chat (narrow) instead of sharing the row; width is the stored one
 *  (or the default) kept within [min, what the layout leaves]. The "changes" tenant is a wider drawer: narrow below
 *  840 px (width = the row minus the gap), else the stored width or 55% of the row, within [360, row - 480]. */
function panelLayout(viewWidth, stored, tenant = "activity") {
  if (tenant === "changes") {
    if (viewWidth < PANEL.chatMin + CHANGES.min) return { narrow: true, width: viewWidth - PANEL.drawerGap };
    const want = Number.isFinite(stored) ? stored : Math.round(viewWidth * CHANGES.def);
    return { narrow: false, width: Math.max(CHANGES.min, Math.min(want, viewWidth - PANEL.chatMin)) };
  }
  const narrow = viewWidth < PANEL.chatMin + PANEL.min;
  const want = Number.isFinite(stored) ? stored : PANEL.def;
  const room = viewWidth - (narrow ? PANEL.drawerGap : PANEL.chatMin);
  return { narrow, width: Math.max(PANEL.min, Math.min(want, room)) };
}

/** Which panel holds the right-hand slot: "changes" when chosen (it needs no availability and is never a fallback),
 *  else the choice ("activity" | "comms") if available, else the other one if available, else null. */
function slotPanel(choice, activityAvailable, commsAvailable) {
  if (choice === "changes") return "changes";
  const first = choice === "comms" ? "comms" : "activity";
  const ok = { activity: !!activityAvailable, comms: !!commsAvailable };
  if (ok[first]) return first;
  const other = first === "comms" ? "activity" : "comms";
  return ok[other] ? other : null;
}

const PANEL_NAMES = { changes: "Changes", activity: "Activity", comms: "Communication" };
/** What the header's Panel button and its menu show. kind: the slot's panel (or null); shown: it is on screen;
 *  activity / comms: available. -> { label, checked (the panel on screen, or null), hidden (per item; hide: "Hide panel") } */
function panelMenu({ kind, shown, activity, comms }) {
  const checked = shown && kind ? kind : null;
  return {
    label: checked ? `Panel: ${PANEL_NAMES[checked]} ▾` : "Panel ▾",
    checked,
    hidden: { changes: false, activity: !activity, comms: !comms, hide: !checked },
  };
}

/** The Communication panel's graph/log split (the graph's share of `total` px): 0.5 when unset or when the two parts
 *  cannot both keep `min` px, else the ratio kept within [min / total, 1 - min / total]. */
function clampSplit(ratio, total, min = 120) {
  if (!Number.isFinite(ratio) || !Number.isFinite(total) || total < 2 * min) return 0.5;
  return Math.max(min / total, Math.min(1 - min / total, ratio));
}

/** The sidebar's width range in px; the default is the minimum. */
const SIDEBAR = { min: 300, max: 600, def: 300 };

/** A stored or dragged sidebar width kept within [min, max]; anything that is not a finite number gives the default. */
function sidebarWidth(stored) {
  if (typeof stored !== "number" || !Number.isFinite(stored)) return SIDEBAR.def;
  return Math.max(SIDEBAR.min, Math.min(SIDEBAR.max, stored));
}

/** A build time as local `YYYY-MM-DD HH:MM`; a string that is not a date comes back as it is. */
function localStamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The Settings page's About card from the main side's build info `{ version, commit, dirty, date, dev }`: the commit
 *  short (7 characters, `-dirty` with changes, `unknown` without one), the build time local with the UTC string as its
 *  title, `run from source` without a build. `commitFull` is what a click copies (null: nothing to copy). */
function buildInfoView(info, fmt = localStamp) {
  const commit = typeof info.commit === "string" && info.commit ? info.commit : null;
  return {
    version: info.dev ? `${info.version} (dev)` : String(info.version),
    commit: commit ? commit.slice(0, 7) + (info.dirty ? "-dirty" : "") : "unknown",
    commitFull: commit,
    built: info.date ? fmt(info.date) : "run from source",
    builtTitle: info.date ? String(info.date) : "",
  };
}

const UiState = { buildInfoView, SIDEBAR, sidebarWidth, keys, folderName, slotPanel, panelMenu, clampSplit, PANEL, CHANGES, panelLayout, listModel, foldMarks, activityAt, CHAT_SCALE, stepScale, readScale, imageMentions, imageSource, VIEWER_ZOOM, fitScale, zoomAt, acceptDelivery, deliveryAck };
globalThis.UiState = UiState;
if (typeof module !== "undefined") module.exports = UiState;
