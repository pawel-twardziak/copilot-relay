// Pure helpers for the session list, chat zoom and images (no DOM).
// Loaded as a classic <script> (sets globalThis.UiState) and via require() in tests.
"use strict";

/** When a session was last used: its last message or tool call (main: last-activity.mjs), else Copilot's updatedAt,
 *  which also moves when the session is only opened or closed. */
const activityAt = (s) => s.lastActivityAt ?? s.updatedAt;
/** Sort key: an open view Copilot does not list yet (no dates: just created) counts as the newest. */
const time = (s) => (activityAt(s) == null ? Infinity : new Date(activityAt(s)).getTime() || 0);

/** Time since `at` (ISO string or ms) in its largest unit, rounded down (a month is 30 days, a year 365); "" when it is
 *  no date, "0 s" for a time in the future. */
function sinceText(at, now = Date.now()) {
  const t = at == null ? NaN : new Date(at).getTime();
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  const days = Math.floor(s / 86400);
  if (days < 30) return `${days} d`;
  return days < 365 ? `${Math.floor(days / 30)} mo` : `${Math.floor(days / 365)} y`;
}

/** Stored-state key of the sidebar's `shown` set: the expanded Closed group among a session's children. */
const keys = { closedChildren: (id) => `\u0000closed-children:${id}` };
/** A folder's name: the last segment of its path (/ or \ separators, trailing ones ignored), the path itself when none. */
const folderName = (cwd) => String(cwd ?? "").split(/[\\/]+/).filter(Boolean).pop() ?? String(cwd ?? "");

const NO_TREE = { parentOf: new Map(), childrenOf: new Map() };

/** A main session: one without a parent among the listed sessions (listed: a Set or Map of ids). */
function isMain(tree, id, listed) {
  const p = tree.parentOf.get(id) ?? null;
  return p === null || p === id || !listed.has(p);
}

/**
 * The sidebar's rows: one flat list of the main sessions, each with its sub-sessions under it. First the pinned ones,
 * then those open in the app (itself or any descendant), then the rest; everywhere the last opened or closed first
 * (moved: id -> ms; without one the last activity stands in; equal dates by id). A main session's place comes from its
 * own date only. A pin counts on a main session only.
 * An open session's children split into Open and Closed (a child with an open descendant is Open), at every level, and
 * so do a closed main session's (all Closed); below a closed child there are no more headers.
 * rows: the listed sessions plus open views Copilot does not list (unique ids). tree: a SessionTree.index result.
 * query: lower-cased filter text; a tree stays whole when any member matches, and while filtering everything is shown
 * expanded (the stored state is untouched).
 * folded: ids of sessions whose descendants are hidden; the folded row lists them in `hidden`.
 * shown: stored keys of the Closed groups the user expanded (collapsed otherwise).
 * Returns Row[], Row = { kind: "session", s, depth, showProject, hasChildren, folded, hidden, main, pinned } or a header
 * { kind: "sub", which: "open" | "closed", key (null for open), depth, count, collapsed, hidden }; an Open header is
 * there only beside a Closed one.
 * (showProject: its folder is shown: a main session's, a child's when it differs from it; hidden: the ids of the
 * hidden descendants, depth-first, [] unless folded; for a header those of its whole group.)
 */
function listModel(rows, { pinned = new Set(), open = new Set(), folded = new Set(), shown = new Set(), moved = new Map(), query = "", tree = NO_TREE } = {}) {
  const match = (s) => `${s.title ?? ""} ${s.cwd ?? ""} ${s.sessionId}`.toLowerCase().includes(query);
  const byId = new Map(rows.map((s) => [s.sessionId, s]));
  const dateOf = (s) => moved.get(s.sessionId) ?? time(s);
  const byDate = (a, b) => {
    const x = dateOf(a.s);
    const y = dateOf(b.s);
    if (x !== y) return y > x ? 1 : -1;
    return (a.s.sessionId > b.s.sessionId) - (a.s.sessionId < b.s.sessionId);
  };
  // a session with its children; ids: the descendants, depth-first; isOpen: it or any descendant is open; matches: the
  // same for the filter. `done` also stops a cycle.
  const done = new Set();
  const build = (id) => {
    done.add(id);
    const s = byId.get(id);
    const kids = [];
    for (const c of tree.childrenOf.get(id) ?? []) if (byId.has(c) && !done.has(c)) kids.push(build(c));
    kids.sort(byDate);
    return {
      s,
      kids,
      ids: kids.flatMap((k) => [k.s.sessionId, ...k.ids]),
      isOpen: open.has(id) || kids.some((k) => k.isOpen),
      matches: !query || match(s) || kids.some((k) => k.matches),
    };
  };
  const roots = [];
  for (const { sessionId: id } of rows) if (!done.has(id) && isMain(tree, id, byId)) roots.push(build(id));
  for (const { sessionId: id } of rows) if (!done.has(id)) roots.push(build(id)); // cycle members

  const out = [];
  const header = (which, key, depth, nodes) => {
    const hidden = nodes.flatMap((n) => [n.s.sessionId, ...n.ids]);
    return { kind: "sub", which, key, depth, count: hidden.length, collapsed: key !== null && !shown.has(key) && !query, hidden };
  };
  const emit = (n, depth, root) => {
    const id = n.s.sessionId;
    const main = depth === 0;
    const hasChildren = n.kids.length > 0;
    const isFolded = hasChildren && !query && folded.has(id);
    out.push({ kind: "session", s: n.s, depth, showProject: main || n.s.cwd !== root.s.cwd, hasChildren, folded: isFolded, hidden: isFolded ? n.ids : [], main, pinned: main && pinned.has(id) });
    if (isFolded) return;
    const opened = n.kids.filter((k) => k.isOpen);
    const closed = n.kids.filter((k) => !k.isOpen);
    const headers = closed.length > 0 && (main || n.isOpen);
    if (headers && opened.length) out.push(header("open", null, depth + 1, opened));
    for (const k of opened) emit(k, depth + 1, root);
    const head = headers ? header("closed", keys.closedChildren(id), depth + 1, closed) : null;
    if (head) out.push(head);
    if (!head?.collapsed) for (const k of closed) emit(k, depth + 1, root);
  };
  const rank = (n) => (pinned.has(n.s.sessionId) ? 0 : n.isOpen ? 1 : 2);
  for (const n of roots.filter((r) => r.matches).sort((a, b) => rank(a) - rank(b) || byDate(a, b))) emit(n, 0, n);
  return out;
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

/** The About section of Settings from the main side's build info `{ version, commit, dirty, date, dev }`: the commit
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

const UiState = { buildInfoView, SIDEBAR, sidebarWidth, keys, folderName, sinceText, isMain, slotPanel, panelMenu, clampSplit, PANEL, CHANGES, panelLayout, listModel, foldMarks, activityAt, CHAT_SCALE, stepScale, readScale, imageMentions, imageSource, VIEWER_ZOOM, fitScale, zoomAt, acceptDelivery, deliveryAck };
globalThis.UiState = UiState;
if (typeof module !== "undefined") module.exports = UiState;
