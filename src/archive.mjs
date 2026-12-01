import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const keys = new WeakMap();
const digest = (value) => createHash("sha256").update(value).digest("hex");
import { DatabaseSync } from "node:sqlite";

function userKey(bytes, protect) {
  const method = protect ? "Protect" : "Unprotect";
  const command =
    "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
    "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());" +
    "[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::" +
    method +
    "($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))";
  const exe = path.join(
    process.env.SystemRoot,
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  const result = spawnSync(
    exe,
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      input: Buffer.from(bytes).toString("base64"),
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    },
  );
  if (result.status !== 0 || !result.stdout.trim())
    throw Error("protected_archive_key_unavailable");
  return Buffer.from(result.stdout.trim(), "base64");
}

function archiveKey(db) {
  const row = db
    .prepare("SELECT mode,wrapped FROM protected_key WHERE singleton=1")
    .get();
  if (row && keys.get(db)?.tag === digest(row.wrapped)) return keys.get(db).key;
  let key, wrapped;
  const mode =
    row?.mode ?? (process.env.MEMORY_SEA_KEY_FILE ? "keyfile" : "dpapi");
  if (mode === "keyfile") {
    if (!process.env.MEMORY_SEA_KEY_FILE)
      throw Error("protected_archive_key_unavailable");
    key = readFileSync(process.env.MEMORY_SEA_KEY_FILE);
    wrapped = Buffer.from(digest(key), "hex");
    if (row && !wrapped.equals(row.wrapped))
      throw Error("protected_archive_key_unavailable");
  } else {
    if (process.platform !== "win32" || mode !== "dpapi")
      throw Error("protected_archive_key_unavailable");
    key = row ? userKey(row.wrapped, false) : randomBytes(32);
    wrapped = row?.wrapped ?? userKey(key, true);
  }
  if (key.length !== 32) throw Error("protected_archive_key_unavailable");
  if (!row)
    db.prepare("INSERT INTO protected_key VALUES(1,?,?)").run(mode, wrapped);
  keys.set(db, { tag: digest(wrapped), key });
  return key;
}

export function archive(home, [action, id, option, file]) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id ?? "") || !file)
    throw Error("Provide an opaque id, type/revision and file");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(home, "archive.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS protected_key(singleton INTEGER PRIMARY KEY CHECK(singleton=1),mode TEXT,wrapped BLOB);
      CREATE TABLE IF NOT EXISTS revisions(id TEXT,revision TEXT,nonce BLOB,tag BLOB,payload BLOB,PRIMARY KEY(id,revision));`);
    if (action === "add") {
      if (!["clinical", "private"].includes(option))
        throw Error("Choose clinical or private");
      const body = Buffer.from(
        JSON.stringify({
          kind: option,
          data: readFileSync(file).toString("base64"),
        }),
      );
      db.exec("BEGIN IMMEDIATE");
      try {
        const key = archiveKey(db),
          rev = digest(body);
        const nonce = randomBytes(12),
          cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(Buffer.from(id + "|" + rev));
        const payload = Buffer.concat([cipher.update(body), cipher.final()]);
        db.prepare("INSERT OR IGNORE INTO revisions VALUES(?,?,?,?,?)").run(
          id,
          rev,
          nonce,
          cipher.getAuthTag(),
          payload,
        );
        db.exec("COMMIT");
        return { id, revision: rev };
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
    if (action !== "restore")
      throw Error("Choose archive add or archive restore");
    const row = db
      .prepare("SELECT * FROM revisions WHERE id=? AND revision=?")
      .get(id, option);
    if (!row) throw Error("Revision not found");
    const cipher = createDecipheriv("aes-256-gcm", archiveKey(db), row.nonce);
    cipher.setAAD(Buffer.from(id + "|" + option));
    cipher.setAuthTag(row.tag);
    const body = Buffer.concat([cipher.update(row.payload), cipher.final()]);
    writeFileSync(
      file,
      Buffer.from(JSON.parse(body.toString()).data, "base64"),
      { flag: "wx", mode: 0o600 },
    );
    return { id, restored: true };
  } finally {
    db.close();
  }
}
