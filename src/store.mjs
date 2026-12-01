import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { baseActivation, fadedFromRecall, learningTrace } from "./policy.mjs";
import { cosine, embed, model, dimension, validVector } from "./vector.mjs";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const words = (s) =>
  [...segmenter.segment(s.normalize("NFKC").toLowerCase())]
    .filter((x) => x.isWordLike)
    .map((x) => x.segment);
const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
function summary(s) {
  if (typeof s !== "string" || !s.trim() || s.length > 600)
    throw Error("summary must contain 1–600 characters");
  return s.trim();
}
function checked(row) {
  if (
    !row ||
    !idPattern.test(String(row.id)) ||
    typeof row.id !== "string" ||
    !["life", "work"].includes(row.kind) ||
    typeof row.source !== "string" ||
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
    correct(id, text) {
      return tx(() => {
        visible(id);
        const value = summary(text);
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
    async search(query, { keyword = false, limit = 6 } = {}) {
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
        const at = now(),
          rows = db
            .prepare(
              "SELECT id,kind,summary,source,tier,model,vec FROM memory WHERE hidden=0 ORDER BY id",
            )
            .all();
        const eligible = new Map(
          rows
            .filter((r) => !fadedFromRecall(r.tier, strength(r.id, at)))
            .map((r) => [r.id, r]),
        );
        const terms = [...new Set(words(query))]
          .map((t) => '"' + t.replaceAll('"', '""') + '"')
          .join(" OR ");
        const kw = terms
          ? db
              .prepare(
                "SELECT id FROM terms WHERE terms MATCH ? ORDER BY rank,id",
              )
              .all(terms)
              .filter((r) => eligible.has(r.id))
          : [];
        const sem = [];
        if (qv)
          for (const r of eligible.values()) {
            if (r.model !== model || r.vec?.byteLength !== dimension * 4)
              continue;
            const v = new Float32Array(
              r.vec.buffer.slice(
                r.vec.byteOffset,
                r.vec.byteOffset + r.vec.byteLength,
              ),
            );
            const score = cosine(qv, v);
            if (score >= 0.4) sem.push({ id: r.id, score });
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
            const { kind, summary, source, tier } = eligible.get(id);
            return { id, kind, summary, source, tier, score };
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

export function contextPacket(results, budget = 360) {
  const lines = [];
  for (const r of results.slice(0, 3)) {
    const line = JSON.stringify({
      id: r.id,
      summary: r.summary,
      source: r.source,
    });
    if ([...lines, line].join("\n").length <= budget) lines.push(line);
  }
  return lines.join("\n");
}
