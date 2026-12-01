import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openSea, contextPacket } from "../src/store.mjs";
import { dimension } from "../src/vector.mjs";

const fixture = {
  id: "exam",
  kind: "life",
  summary: "geometry exam",
  source: "demo/journal",
};
const work = {
  id: "desk",
  kind: "work",
  summary: "study desk",
  source: "examples/study-desk.md",
};
function vector(s) {
  const v = Array(dimension).fill(0);
  v[/exam|assessment|algebra/.test(s) ? 0 : 1] = 1;
  return v;
}
function setup(t, options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "memory-sea-"));
  const db = openSea(dir, {
    encode: async (texts) => texts.map(vector),
    ...options,
  });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}
test("keyword and semantic-only hits use the same source-linked store", async (t) => {
  const { db } = setup(t);
  db.import([fixture, work]);
  assert.equal((await db.search("geometry")).vectorStatus, "unindexed");
  await db.index();
  assert.deepEqual(
    (await db.search("assessment", { keyword: true })).results,
    [],
  );
  const q = await db.search("assessment");
  assert.equal(q.mode, "hybrid");
  assert.equal(q.results[0].source, fixture.source);
  const packet = contextPacket((await db.search("study desk")).results);
  assert.ok(packet.includes(work.source));
  assert.ok(packet.length <= 360);
});
test("corrections invalidate vectors, suppression survives reimport and restart", async (t) => {
  const { db, dir } = setup(t);
  db.import([fixture]);
  await db.index();
  db.correct("exam", "algebra practice");
  assert.equal(
    (await db.search("geometry", { keyword: true })).results.length,
    0,
  );
  assert.equal((await db.search("assessment")).vectorStatus, "unindexed");
  await db.index();
  db.suppress("exam");
  assert.equal(db.import([fixture]).added, 0);
  const reopened = openSea(dir);
  try {
    assert.equal((await reopened.search("algebra")).results.length, 0);
  } finally {
    reopened.close();
  }
});
test("idempotent learning, time-based fading and explicit retention", async (t) => {
  let at = 1000000;
  const { db } = setup(t, { now: () => at });
  db.import([fixture, work]);
  db.retain("desk");
  for (const e of ["one", "one", "two", "three"]) db.learn("exam", e);
  assert.equal(db.learn("exam", "three").confirmed, 3);
  assert.equal((await db.search("geometry")).results[0].tier, "middle");
  at += 2000 * 86400000;
  assert.equal((await db.search("geometry")).results.length, 0);
  assert.equal((await db.search("study")).results[0].tier, "long");
});
test("offline fallback, protected type rejection and atomic imports", async (t) => {
  let online = true;
  const { db } = setup(t, {
    encode: async (texts) => {
      if (!online) throw Error();
      return texts.map(vector);
    },
  });
  assert.throws(() => db.import([fixture, { ...work, kind: "clinical" }]));
  assert.equal(db.import([fixture]).added, 1);
  await db.index();
  online = false;
  const r = await db.search("geometry");
  assert.equal(r.vectorStatus, "unavailable");
  assert.equal(r.results[0].id, "exam");
});
test("suppression during a delayed vector call never returns the old text", async (t) => {
  let withdraw = false;
  const { db } = setup(t, {
    encode: async (texts) => {
      if (withdraw) db.suppress("exam");
      return texts.map(vector);
    },
  });
  db.import([fixture]);
  await db.index();
  withdraw = true;
  assert.deepEqual((await db.search("assessment")).results, []);
});
