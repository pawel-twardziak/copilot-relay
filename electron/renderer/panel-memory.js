// Per-session memory of the side panel (which tenant holds the slot, the changes browser's own state), kept in
// localStorage as a map from session id to a record. Pure: parsing, validation and pruning only.
(() => {
const KEY = "copilot-sessions.changes-sessions.v1";
const TENANTS = ["activity", "comms", "changes"];
const SECTIONS = ["files", "git", "other"]; // of the file browser's list

/** `{ tenant, hidden }` when `raw` is a valid slot record, else null. */
function parseSlot(raw) {
  if (!raw || typeof raw !== "object" || !TENANTS.includes(raw.tenant) || typeof raw.hidden !== "boolean") return null;
  return { tenant: raw.tenant, hidden: raw.hidden };
}

/** A record with every invalid field dropped (each is validated alone); null when nothing valid is left. */
function parseRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = {};
  const slot = parseSlot(raw.slot);
  if (slot) rec.slot = slot;
  if (typeof raw.maximized === "boolean") rec.maximized = raw.maximized;
  if (typeof raw.listFolded === "boolean") rec.listFolded = raw.listFolded;
  if (raw.sel === null) rec.sel = null;
  else if (raw.sel && typeof raw.sel.key === "string" && typeof raw.sel.version === "string") {
    rec.sel = { key: raw.sel.key, version: raw.sel.version };
    if (SECTIONS.includes(raw.sel.section)) rec.sel.section = raw.sel.section;
  }
  if (raw.link === null) rec.link = null;
  else if (raw.link && typeof raw.link.path === "string" && (raw.link.line === null || typeof raw.link.line === "number")) rec.link = { path: raw.link.path, line: raw.link.line };
  const sections = SECTIONS.filter((name) => typeof raw.sections?.[name] === "boolean");
  if (sections.length) rec.sections = Object.fromEntries(sections.map((name) => [name, raw.sections[name]])); // true: folded
  if (typeof raw.filter === "string") rec.filter = raw.filter;
  return Object.keys(rec).length ? rec : null;
}

/** The stored JSON text as a Map of session id to record; any parse error or wrong shape gives an empty Map. */
function parse(text) {
  const map = new Map();
  let raw;
  try { raw = JSON.parse(text); } catch { return map; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  for (const [id, value] of Object.entries(raw)) {
    const rec = parseRecord(value);
    if (rec) map.set(id, rec);
  }
  return map;
}

function serialize(map) {
  return JSON.stringify(Object.fromEntries(map));
}

/** Drops the records of sessions not in `liveIds`; true when any was removed. */
function prune(map, liveIds) {
  let removed = false;
  for (const id of [...map.keys()]) {
    if (!liveIds.has(id)) { map.delete(id); removed = true; }
  }
  return removed;
}

/** The slot of session `id`: its own when remembered, else `def` (`own` tells which). */
function slotOf(map, id, def) {
  const slot = map.get(id)?.slot;
  return slot ? { ...slot, own: true } : { tenant: def.tenant, hidden: def.hidden, own: false };
}

const PanelMemory = { KEY, parse, serialize, prune, slotOf, parseSlot };
globalThis.PanelMemory = PanelMemory;
if (typeof module !== "undefined") module.exports = PanelMemory;
})();
