import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { archive } from "../src/archive.mjs";
import { openSea } from "../src/store.mjs";

test("encrypted revisions restore byte-for-byte and stay out of ordinary search", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "sea-vault-")),
    file = path.join(dir, "source");
  const prior = process.env.MEMORY_SEA_KEY_FILE;
  t.after(() => {
    if (prior === undefined) delete process.env.MEMORY_SEA_KEY_FILE;
    else process.env.MEMORY_SEA_KEY_FILE = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.MEMORY_SEA_KEY_FILE = path.join(dir, "key");
  writeFileSync(process.env.MEMORY_SEA_KEY_FILE, randomBytes(32), {
    mode: 0o600,
  });
  writeFileSync(file, "synthetic cobalt revision one");
  const a = archive(dir, ["add", "synthetic", "clinical", file]);
  writeFileSync(file, "synthetic cobalt revision two");
  const b = archive(dir, ["add", "synthetic", "clinical", file]);
  assert.notEqual(a.revision, b.revision);
  const target = path.join(dir, "restored");
  archive(dir, ["restore", "synthetic", a.revision, target]);
  assert.equal(readFileSync(target, "utf8"), "synthetic cobalt revision one");
  assert.throws(() =>
    archive(dir, ["restore", "synthetic", a.revision, target]),
  );
  const sea = openSea(dir);
  try {
    assert.deepEqual((await sea.search("cobalt")).results, []);
  } finally {
    sea.close();
  }
  const db = new DatabaseSync(path.join(dir, "archive.sqlite"));
  db.prepare("UPDATE revisions SET tag=zeroblob(16) WHERE revision=?").run(
    b.revision,
  );
  db.close();
  assert.throws(() =>
    archive(dir, [
      "restore",
      "synthetic",
      b.revision,
      path.join(dir, "invalid"),
    ]),
  );
});
