import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { baseActivation, fadedFromRecall, learningTrace } from "./policy.mjs";
import { cosine, embed, model, dimension, validVector } from "./vector.mjs";
import { excerpt } from "./recall.mjs";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const words = (s) =>
  [...segmenter.segment(s.normalize("NFKC").toLowerCase())]
    .filter((x) => x.isWordLike)
    .map((x) => x.segment);
const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
function summary(s) {
  if (typeof s !== "string" || !s.isWellFormed() || s.includes("\0") || !s.trim() || s.length > 600)
    throw Error("summary must contain 1–600 characters");
  return s;
}
function checked(row) {
  if (
    !row ||
    !idPattern.test(String(row.id)) ||
    typeof row.id !== "string" ||
    !["life", "work"].includes(row.kind) ||
    typeof row.source !== "string" ||
    !row.source.isWellFormed() || row.source.includes("\0") ||
    !row.source.trim() ||
    row.source.length > 400 ||
    Object.keys(row).some(
      (k) => !["id", "kind", "summary", "source"].includes(k),
    )
  )
    throw Error("Expected id, kind (life/work), summary and source only");
  return { ...row, summary: summary(row.summary) };
}
export function openSea(home, { encode = embed, now = Date.now } = {}) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(home, "memory.sqlite"));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS memory(id TEXT PRIMARY KEY,kind TEXT NOT NULL,summary TEXT NOT NULL,source TEXT NOT NULL,
      tokens TEXT NOT NULL,tier TEXT NOT NULL DEFAULT 'working',hidden INTEGER NOT NULL DEFAULT 0,
      rev INTEGER NOT NULL DEFAULT 1,vec BLOB,model TEXT);
    CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(id UNINDEXED,tokens);
    CREATE TABLE IF NOT EXISTS editions(id TEXT,rev INTEGER,payload BLOB NOT NULL,
      digest TEXT NOT NULL,PRIMARY KEY(id,rev));
    CREATE INDEX IF NOT EXISTS by_source ON memory(source,id) WHERE hidden=0;
    CREATE INDEX IF NOT EXISTS by_model ON memory(model) WHERE hidden=0 AND vec IS NOT NULL;
    CREATE TABLE IF NOT EXISTS learning(id TEXT,event TEXT,at INTEGER,PRIMARY KEY(id,event));
    CREATE TRIGGER IF NOT EXISTS terms_add AFTER INSERT ON memory WHEN new.hidden=0 BEGIN
      INSERT INTO terms VALUES(new.id,new.tokens); END;
    CREATE TRIGGER IF NOT EXISTS terms_edit AFTER UPDATE OF tokens,hidden ON memory BEGIN
      DELETE FROM terms WHERE id=old.id;
      INSERT INTO terms SELECT new.id,new.tokens WHERE new.hidden=0; END;`);
  function tx(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function visible(id) {
    const r = db
      .prepare("SELECT * FROM memory WHERE id=? AND hidden=0")
      .get(id);
    if (!r) throw Error("No active memory with that id");
    return r;
  }
  const history = db.prepare(
    "SELECT event AS id,at AS atMs FROM learning WHERE id=? ORDER BY at,event",
  );
  const projection = "id,kind,summary,source,tier,rev";
  const byId = db.prepare("SELECT " + projection + " FROM memory WHERE hidden=0 AND id=?");
  const get = (id) => {
    const row = byId.get(id);
    if (!row) throw Error("not_found");
    return row;
  };
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const addedAt = db.prepare("SELECT at FROM learning WHERE id=? AND event='@encode'");
  const lexical = db.prepare("SELECT id FROM terms WHERE terms MATCH ? ORDER BY rank,id");
  const vectors = db.prepare("SELECT id,vec FROM memory WHERE hidden=0 AND model=? AND vec IS NOT NULL");
  function strength(id, at) {
    return baseActivation(
      learningTrace(
        history
          .all(id)
          .map((e) => ({
            ...e,
            kind: e.id === "@encode" ? "encode" : "confirmed_recall",
          })),
      ),
      at,
    );
  }
  return {
    close: () => db.close(),
    get,
    edition(id, rev) {
      const row = get(id);
      if (row.rev === rev) return row;
      const saved = db.prepare("SELECT payload,digest FROM editions WHERE id=? AND rev=?").get(id, rev);
      if (!saved) throw Error("not_found");
      const bytes = brotliDecompressSync(saved.payload, { maxOutputLength: 16384 });
      if (digest(bytes) !== saved.digest) throw Error("edition_corrupt");
      return JSON.parse(bytes);
    },
    browse({ source = "", before = 0, limit = 16 } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
          !Number.isSafeInteger(before) || before < 0) throw Error("invalid_request");
      const sql = "SELECT rowid AS cursor," + projection + " FROM memory WHERE hidden=0" +
        (source ? " AND source=?" : "") + " AND rowid<? ORDER BY rowid DESC LIMIT ?";
      const results = db.prepare(sql).all(...(source ? [source] : []), before || Number.MAX_SAFE_INTEGER, limit + 1);
      const more = results.length > limit;
      if (more) results.pop();
      for (const item of results) item.time = addedAt.get(item.id)?.at;
      return { results, next: more ? results.at(-1).cursor : null };
    },
    overview() {
      const groups = db.prepare("SELECT source AS id,count(*) AS count FROM memory WHERE hidden=0 GROUP BY source ORDER BY count DESC,id").all();
      return { total: groups.reduce((n, g) => n + g.count, 0), groups, mode: "local" };
    },
    import(rows) {
      if (!Array.isArray(rows)) throw Error("Expected a JSON array");
      return tx(() => {
        let added = 0;
        for (const r of rows.map(checked)) {
          const old = db.prepare("SELECT * FROM memory WHERE id=?").get(r.id);
          if (old) {
            if (
              !old.hidden &&
              (old.summary !== r.summary ||
                old.source !== r.source ||
                old.kind !== r.kind)
            )
              throw Error(
                "Existing id differs. Use correct, or choose a new id.",
              );
            continue;
          }
          db.prepare(
            "INSERT INTO memory(id,kind,summary,source,tokens) VALUES(?,?,?,?,?)",
          ).run(r.id, r.kind, r.summary, r.source, words(r.summary).join(" "));
          db.prepare("INSERT INTO learning VALUES(?,?,?)").run(
            r.id,
            "@encode",
            now(),
          );
          added++;
        }
        return { added };
      });
    },
    correct(id, text, expectedRev) {
      return tx(() => {
        const current = get(id);
        if (expectedRev !== undefined && current.rev !== expectedRev) throw Error("version_changed");
        const value = summary(text);
        const bytes = Buffer.from(JSON.stringify(current));
        const packed = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
        if (!brotliDecompressSync(packed).equals(bytes)) throw Error("edition_corrupt");
        db.prepare("INSERT INTO editions VALUES(?,?,?,?)").run(id, current.rev, packed, digest(bytes));
        db.prepare(
          "UPDATE memory SET summary=?,tokens=?,rev=rev+1,vec=NULL,model=NULL WHERE id=?",
        ).run(value, words(value).join(" "), id);
        return { id, corrected: true };
      });
    },
    suppress(id) {
      return tx(() => {
        visible(id);
        db.prepare(
          "UPDATE memory SET hidden=1,rev=rev+1,vec=NULL,model=NULL WHERE id=?",
        ).run(id);
        return { id, suppressed: true };
      });
    },
    learn(id, event) {
      if (typeof event !== "string" || !idPattern.test(event))
        throw Error("Provide a distinct confirmed event id");
      return tx(() => {
        visible(id);
        db.prepare("INSERT OR IGNORE INTO learning VALUES(?,?,?)").run(
          id,
          event,
          now(),
        );
        const { n } = db
          .prepare("SELECT count(*) AS n FROM learning WHERE id=? AND event<>?")
          .get(id, "@encode");
        if (n >= 3)
          db.prepare(
            "UPDATE memory SET tier='middle' WHERE id=? AND tier='working'",
          ).run(id);
        return { id, tier: visible(id).tier, confirmed: n };
      });
    },
    retain(id) {
      return tx(() => {
        visible(id);
        db.prepare("UPDATE memory SET tier='long' WHERE id=?").run(id);
        return { id, tier: "long" };
      });
    },
    async index() {
      const dirty = db
        .prepare(
          "SELECT id,rev,summary FROM memory WHERE hidden=0 AND (vec IS NULL OR model IS NOT ?) ORDER BY id",
        )
        .all(model);
      const put = db.prepare(
        "UPDATE memory SET vec=?,model=? WHERE id=? AND rev=? AND hidden=0",
      );
      let indexed = 0;
      for (let i = 0; i < dirty.length; i += 8) {
        const batch = dirty.slice(i, i + 8),
          vectors = await encode(batch.map((r) => r.summary));
        if (
          !Array.isArray(vectors) ||
          vectors.length !== batch.length ||
          !vectors.every(validVector)
        )
          throw Error("Invalid embeddings");
        tx(() =>
          batch.forEach((r, j) => {
            indexed += Number(
              put.run(
                Buffer.from(Float32Array.from(vectors[j]).buffer),
                model,
                r.id,
                r.rev,
              ).changes,
            );
          }),
        );
      }
      return { indexed, model };
    },
    async search(query, { keyword = false, limit = 6, source = "" } = {}) {
      if (
        typeof query !== "string" ||
        !query.trim() ||
        query.length > 500 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 30
      )
        throw Error("Invalid query or limit");
      let qv,
        vectorStatus = keyword ? "disabled" : "unindexed";
      if (
        !keyword &&
        db
          .prepare(
            "SELECT 1 FROM memory WHERE hidden=0 AND model=? AND vec IS NOT NULL LIMIT 1",
          )
          .get(model)
      ) {
        try {
          [qv] = await encode([query]);
          if (!validVector(qv)) throw Error();
          vectorStatus = "available";
        } catch {
          qv = null;
          vectorStatus = "unavailable";
        }
      }
      db.exec("BEGIN");
      try {
        const at = now(), eligible = new Map();
        function include(id) {
          if (eligible.has(id)) return true;
          const r = byId.get(id);
          if (!r || (source && r.source !== source)) return false;
          if (r.tier !== "long" && fadedFromRecall(r.tier, strength(id, at))) return false;
          eligible.set(id, r);
          return true;
        }
        const terms = [...new Set(words(query))]
          .map((t) => '"' + t.replaceAll('"', '""') + '"')
          .join(" OR ");
        const kw = [];
        if (terms) for (const hit of lexical.iterate(terms)) {
          if (include(hit.id)) kw.push(hit);
          // Hybrid fusion can promote the same document from deep in both lists.
          if (!qv && kw.length === limit) break;
        }
        const sem = [];
        if (qv)
          for (const r of vectors.iterate(model)) {
            if (r.vec.byteLength !== dimension * 4) continue;
            const v = new Float32Array(r.vec.buffer, r.vec.byteOffset, dimension);
            const score = cosine(qv, v);
            if (score >= 0.4 && include(r.id)) sem.push({ id: r.id, score });
          }
        sem.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
        const scores = new Map();
        for (const list of [kw, sem])
          list.forEach((r, i) =>
            scores.set(r.id, (scores.get(r.id) ?? 0) + 1 / (61 + i)),
          );
        const results = [...scores]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, limit)
          .map(([id, score]) => {
            const { kind, summary, source, tier, rev } = eligible.get(id);
            return { id, kind, summary, source, tier, rev, score };
          });
        db.exec("COMMIT");
        return { mode: qv ? "hybrid" : "keyword", vectorStatus, results };
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

export function contextPacket(results, budget = 360, query = "") {
  const lines = [];
  for (const r of results.slice(0, 3)) {
    const line = JSON.stringify({
      id: r.id,
      summary: r.summary,
      source: r.source,
    });
    if ([...lines, line].join("\n").length <= budget) lines.push(line);
    else {
      const span = excerpt(r, query, [], 120);
      const short = JSON.stringify({ id: r.id, rev: r.rev, source: r.source, summary: span.text, start: span.start, partial: true });
      const ref = JSON.stringify({ id: r.id, rev: r.rev, partial: true });
      for (const reduced of [short, ref]) if ([...lines, reduced].join("\n").length <= budget) {
        lines.push(reduced);
        break;
      }
    }
  }
  return lines.join("\n");
}
