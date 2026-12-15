import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true }); fs.renameSync(tmp, file); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}

export function checkedReleaseDirectory(root) {
  const releases = path.join(root, 'releases');
  const directory = fs.lstatSync(releases);
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('publication_path_mismatch');
  return releases;
}

export function publishedPath(root, fallback = path.join(root, 'sea.db')) {
  const file = path.join(root, 'published.json');
  let bytes;
  try { bytes = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
  let manifest;
  try { manifest = JSON.parse(bytes); } catch { throw new Error('invalid_publication_manifest'); }
  if (!Number.isSafeInteger(manifest?.version) || manifest.version < 1 || manifest.file !== `sea-v${manifest.version}.db`) throw new Error('invalid_publication_manifest');
  try {
    const resolved = path.join(checkedReleaseDirectory(root), manifest.file);
    const snapshot = fs.lstatSync(resolved);
    if (!snapshot.isFile() || snapshot.isSymbolicLink()) throw new Error('publication_path_mismatch');
    return resolved;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('published_snapshot_missing');
    throw error;
  }
}

export function verifySqlite(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check').all().some((r) => r.integrity_check !== 'ok')) throw new Error('sqlite_integrity_failed');
    return true;
  } finally { db.close(); }
}

export function acquireSyncLock(root) {
  fs.mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(path.join(root, 'sync-lock.db'));
  try {
    db.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS admission(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE');
  } catch {
    db.close();
    throw new Error('sync_already_running');
  }
  // The OS releases SQLite's writer lock even after a process crash.
  return () => { db.exec('ROLLBACK'); db.close(); };
}
