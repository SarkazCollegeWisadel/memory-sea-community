import { readFileSync, statSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";

const fingerprint = /^[0-9a-f]{64}$/;
export function selection(ids, limit) {
  return Array.isArray(ids) && ids.length >= 1 && ids.length <= 3 &&
    ids.every(i => Number.isInteger(i) && i >= 0 && i < limit) && new Set(ids).size === ids.length;
}

// Only fingerprints and sentence numbers survive restart. This optional index
// is expendable. Failure to read or save never changes the source record.
export function indexCache(file) {
  const map = new Map();
  if (file) try {
    const stat = statSync(file);
    if (stat.isFile() && stat.size <= 256 * 1024) {
      const entries = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(entries)) for (const pair of entries.slice(-2048)) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && fingerprint.test(pair[0]) && selection(pair[1], 100))
          map.set(pair[0], Object.freeze(pair[1]));
      }
    }
  } catch { /* A missing or unreadable index is an empty cache. */ }
  return {
    get size() { return map.size; },
    get: key => map.get(key),
    set(key, ids) {
      map.set(key, Object.freeze(ids));
      if (map.size > 2048) map.delete(map.keys().next().value);
      if (!file) return;
      const tmp = file + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(tmp, JSON.stringify([...map]), { flag: "wx", mode: 0o600 });
        renameSync(tmp, file);
      } catch {
        try { unlinkSync(tmp); } catch { /* A cache miss never blocks recall. */ }
      }
    }
  };
}
