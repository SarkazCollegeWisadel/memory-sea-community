import { randomUUID, createHash } from "node:crypto";

export const failure = (code, status = 400) => Object.assign(Error(code), { status });
export function fields(data, allowed) {
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      Object.keys(data).some(k => !allowed.includes(k))) throw failure("invalid_request");
}
export function identifier(id) {
  if (typeof id !== "string" || !/^[\w-]{1,80}$/.test(id)) throw failure("invalid_id");
  return id;
}
function digest(entry) {
  return createHash("sha256").update(JSON.stringify(entry)).digest("hex");
}

// A proposal has no write capability. Only the owner listener can enter decide().
// An intentional restart forgets all pending drafts, including partially authorized ones.
export function reviews(store, verify, now = Date.now) {
  const waiting = new Map(), receipts = new Map();
  let occupied = false;
  function finish(draft, state, result) {
    waiting.delete(draft.ticket);
    const outcome = { ticket: draft.ticket, state, ...(result && { id: result.id, rev: result.rev }) };
    receipts.set(draft.ticket, outcome);
    if (receipts.size > 256) receipts.delete(receipts.keys().next().value);
    return outcome;
  }
  function prune() {
    for (const draft of waiting.values()) if (draft.expires <= now()) finish(draft, "expired");
  }
  return {
    propose(input, origin = "Harness") {
      fields(input, ["id", "rev", "summary"]);
      const { id, rev, summary } = input;
      if (typeof summary !== "string" || !summary.trim() || !summary.isWellFormed() ||
          summary.length > store.maxLength || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/.test(summary))
        throw failure("invalid_text");
      let current;
      if (id !== undefined) {
        current = store.get(identifier(id));
        if (!current || current.rev !== rev) throw failure("version_changed", 409);
        if (current.editable === false) throw failure("not_editable", 403);
        if (current.summary === summary) throw failure("unchanged");
      } else if (rev !== undefined) throw failure("invalid_request");
      prune();
      const change = { origin, id, rev, source: current?.source, before: current?.summary, after: summary };
      const previous = [...waiting.values()].find(d => d.id === id && d.rev === rev &&
        d.after === change.after && d.origin === origin);
      if (!previous && waiting.size >= 32) throw failure("queue_full", 429);
      const draft = previous || Object.freeze({ ...change, ticket: randomUUID(), expires: now() + 600000 });
      waiting.set(draft.ticket, draft);
      return { ticket: draft.ticket, state: "pending", expires: draft.expires };
    },
    receipt(data) {
      fields(data, ["ticket"]);
      prune();
      if (waiting.has(data.ticket)) return { ticket: data.ticket, state: "pending" };
      const result = receipts.get(data.ticket);
      if (!result) throw failure("unknown_ticket", 404);
      return result;
    },
    size() { prune(); return waiting.size; },
    list() {
      prune();
      return [...waiting.values()].map(d => ({ ...d, digest: digest(d) }));
    },
    async decide(data) {
      fields(data, ["ticket", "digest", "action"]);
      if (occupied) throw failure("busy", 409);
      prune();
      const draft = waiting.get(data.ticket);
      if (!draft || data.digest !== digest(draft)) throw failure("stale_proposal", 409);
      if (data.action === "reject") return finish(draft, "rejected");
      if (data.action !== "approve" || !verify) throw failure("owner_required", 403);
      occupied = true;
      try {
        if (await verify(draft, digest(draft)) !== true) throw failure("owner_required", 403);
        if (draft.expires <= now() || waiting.get(draft.ticket) !== draft) return finish(draft, "expired");
        if (draft.id !== undefined) {
          const latest = store.get(draft.id);
          if (!latest || latest.rev !== draft.rev || latest.summary !== draft.before || latest.source !== draft.source)
            return finish(draft, "conflict");
        }
        // Consume before handing control to an asynchronous publisher. It rechecks the revision under lock.
        finish(draft, "publishing");
        try { return finish(draft, "applied", await store.apply(draft)); }
        catch (err) {
          finish(draft, "failed");
          throw failure(err.message === "version_changed" ? "version_changed" : "publish_failed", 409);
        }
      } finally { occupied = false; }
    }
  };
}

export function ordinaryStore(sea) {
  return {
    ...sea, maxLength: 600,
    apply({ id, rev, after }) {
      if (id !== undefined) sea.correct(id, after, rev);
      else {
        id = randomUUID();
        sea.import([{ id, summary: after, source: "notebook", kind: "work" }]);
      }
      return sea.get(id);
    }
  };
}
