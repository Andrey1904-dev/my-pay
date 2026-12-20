// A tab's baseline is what the user saw, never the latest localStorage value
// (another tab can have written it). Only PWA-owned paths may be changed.
import { normalizeExtra, structuredCloneSafe } from "./state.js";

const fields = ["theme", "displayName", "templates", "undo"];
const maps = ["payday", "shiftMeta", "workdayOverrides", "slips"];
const slipFields = ["gross", "withheld", "advance", "net", "second"];
const keys = (a,b) => new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const read = (obj,path) => path.reduce((v,k) => v?.[k], obj);

function validPath([root, key, field, ...rest]) {
  if (rest.length) return false;
  if (fields.includes(root)) return key === undefined;
  if (root === "payday") return ["advanceDay","salaryDay"].includes(key) && field === undefined;
  if (root === "slips") return /^\d{4}-\d{2}$/.test(key) && slipFields.includes(field);
  return ["shiftMeta","workdayOverrides"].includes(root) && /^\d{4}-\d{2}-\d{2}$/.test(key) && field === undefined;
}

export function metadataChanges(before, after) {
  const changes = [];
  function add(...path) {
    const from = read(before,path), to = read(after,path);
    if (validPath(path) && !same(from,to)) changes.push({ path, from, to });
  }
  for (const root of fields) add(root);
  for (const root of maps) {
    for (const key of keys(before[root],after[root])) {
      if (root === "slips") {
        for (const field of slipFields) add(root,key,field);
      } else add(root,key);
    }
  }
  return structuredCloneSafe(changes);
}

export function mergeMetadata(remote, changes) {
  const current = normalizeExtra(remote);
  const payload = structuredCloneSafe(remote);
  let changed = false;
  for (const {path,from,to} of changes) {
    if (!validPath(path)) return null;
    const value = read(current,path);
    if (same(value,to)) continue; // already committed, e.g. lost response
    if (!same(value,from)) return null;
    let target = payload;
    for (const key of path.slice(0,-1)) {
      // Preserve a missing payday sibling at its old default, not zero.
      if (target[key] == null) target[key] = key === "payday" ? { ...current.payday } : {};
      if (typeof target[key] !== "object" || Array.isArray(target[key])) return null;
      target = target[key];
    }
    const key = path.at(-1);
    if (to === undefined) delete target[key];
    else target[key] = to;
    changed = true;
  }
  return { payload, changed };
}
