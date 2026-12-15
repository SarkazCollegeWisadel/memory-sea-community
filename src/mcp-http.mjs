import { createHash, timingSafeEqual, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { handleMcpRequest } from "./mcp.mjs";

const MAX_BODY_BYTES = 128 * 1024;
const TOKEN_PATTERN = /^[\x21-\x7e]{8,256}$/;

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function normalizeHostname(rawHost) {
  return /^(\[::1\]|[\w.-]+)(?::\d{1,5})?$/.exec(String(rawHost || "").toLowerCase())?.[1] || "";
}

export function loadMcpHttpConfig(env = process.env) {
  const host = String(env.MEMORY_SEA_MCP_HOST || "127.0.0.1").trim() || "127.0.0.1";
  const portRaw = env.MEMORY_SEA_MCP_PORT ?? "8790";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("MEMORY_SEA_MCP_PORT must be an integer between 0 and 65535.");
  }

  let token = typeof env.MEMORY_SEA_MCP_TOKEN === "string" ? env.MEMORY_SEA_MCP_TOKEN.trim() : "";
  if (!token && typeof env.MEMORY_SEA_MCP_TOKEN_FILE === "string" && env.MEMORY_SEA_MCP_TOKEN_FILE.trim()) {
    token = readFileSync(env.MEMORY_SEA_MCP_TOKEN_FILE.trim(), "utf8").trim();
  }
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error(
      "Set MEMORY_SEA_MCP_TOKEN or MEMORY_SEA_MCP_TOKEN_FILE with an 8-256 char visible ASCII token.",
    );
  }

  const allowedHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
  const normalizedBind = normalizeHostname(host);
  if (normalizedBind && normalizedBind !== "0.0.0.0" && normalizedBind !== "::") {
    allowedHosts.add(normalizedBind);
  }
  const extraHosts = String(env.MEMORY_SEA_MCP_ALLOWED_HOSTS || "")
    .split(",")
    .map((item) => normalizeHostname(item))
    .filter(Boolean);
  for (const item of extraHosts) allowedHosts.add(item);

  return { host, port, token, allowedHosts: [...allowedHosts] };
}

export function writeJson(res, statusCode, payload, extraHeaders = {}) {
  const headers = {
    "cache-control": "no-store",
    ...(payload === undefined ? {} : { "content-type": "application/json; charset=utf-8" }),
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  res.end(payload === undefined ? undefined : JSON.stringify(payload));
}

export async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error("Payload too large");
      err.code = "BODY_TOO_LARGE";
      throw err;
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal:true }).decode(Buffer.concat(chunks))); }
  catch { throw new SyntaxError("invalid_json"); }
}

export function bearer(token) {
  if (!TOKEN_PATTERN.test(token || "")) throw Error("invalid_token");
  const hash = sha256(token);
  return req => {
    const match = /^Bearer ([\x21-\x7e]{8,256})$/i.exec(req.headers.authorization || "");
    return !!match && timingSafeEqual(sha256(match[1]), hash);
  };
}

export function createMcpHttpServer(sea, config) {
  if (!config || !TOKEN_PATTERN.test(config.token || "")) {
    throw new Error("Invalid MCP HTTP configuration: token is required.");
  }
  const authenticated = bearer(config.token);
  const sessions = new Map();
  const allowedHosts = new Set(
    (config.allowedHosts || ["127.0.0.1", "localhost", "[::1]"]).map(normalizeHostname).filter(Boolean),
  );

  const server = createServer(async (req, res) => {
    const reqHost = normalizeHostname(req.headers.host);
    const origin = req.headers.origin;
    const secFetchSite = typeof req.headers["sec-fetch-site"] === "string"
      ? req.headers["sec-fetch-site"].trim().toLowerCase()
      : "";

    if (!allowedHosts.has(reqHost) || origin !== undefined || (secFetchSite && secFetchSite !== "none") ||
        (config.loopback && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress))) {
      writeJson(res, 403, { error: "forbidden_host_or_origin" });
      return;
    }

    const route = req.url;
    if (!config.health && route === "/health" && req.method === "GET") {
      writeJson(res, 200, {
        ok: true,
        service: "memory-sea-community-mcp",
        transport: "streamable-http",
        mode: sea.names ? "read-and-propose" : "read-only",
      });
      return;
    }

    if (!authenticated(req)) {
      writeJson(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
      return;
    }

    if (config.health && route === "/health" && req.method === "GET") {
      try { writeJson(res, 200, config.health()); }
      catch { writeJson(res, 503, { error: "publication_unavailable" }); }
      return;
    }
    if (sea.names && route === "/v1" && req.method === "GET") {
      return writeJson(res, 200, { method: "POST /v1/{name}", body: "JSON", tools:
        (await sea.tools()).filter(t => sea.names.has(t.name)), writes: "Proposals only. Independent local approval required." });
    }
    const tool = route?.startsWith("/v1/") ? route.slice(4) : "";
    if (route !== "/mcp" && !sea.names?.has(tool)) {
      writeJson(res, 404, { error: "not_found" });
      return;
    }
    const sid = req.headers["mcp-session-id"];
    if (req.method === "DELETE" && !tool) {
      sessions.delete(sid);
      writeJson(res, 204);
      return;
    }
    if (req.method !== "POST") {
      writeJson(res, 405, { error: "method_not_allowed" }, { allow: "POST, DELETE" });
      return;
    }
    const contentType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      writeJson(res, 415, { error: "unsupported_media_type" });
      return;
    }

    try {
      const payload = await readJsonBody(req);
      if (tool) return writeJson(res, 200, await sea.invoke(tool, payload));
      const extra = {};
      if (config.sessions && payload?.jsonrpc === "2.0") {
        const now = Date.now();
        for (const [id, at] of sessions) if (now - at > 1800000) sessions.delete(id);
        if (payload.method === "initialize" && payload.id !== undefined) {
          if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
          const id = randomUUID();
          sessions.set(id, now);
          extra["mcp-session-id"] = id;
        } else if (sid) {
          if (!sessions.has(sid)) return writeJson(res, 404, { error: "session_not_found" });
          sessions.set(sid, now);
        }
      }
      const reply = await handleMcpRequest(sea, payload);
      if (reply === null) {
        writeJson(res, 202);
        return;
      }
      writeJson(res, reply.error?.code === -32600 ? 400 : 200, reply, extra);
    } catch (error) {
      if (error?.code === "BODY_TOO_LARGE") {
        writeJson(res, 413, { error: "payload_too_large" }, { connection: "close" });
        return;
      }
      if (error instanceof SyntaxError) {
        writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (["not_found","version_changed","publication_not_ready","invalid_request"].includes(error.message))
        return writeJson(res, ({ not_found: 404, version_changed: 409, publication_not_ready: 503, invalid_request: 400 })[error.message], { error: error.message });
      if (error.status && /^[a-z_]+$/.test(error.message))
        return writeJson(res, error.status, { error: error.message });
      writeJson(res, 500, { error: "internal_error" });
    }
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}

export async function serveMcpHttp(sea, config = loadMcpHttpConfig()) {
  const server = createMcpHttpServer(sea, config);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  process.stderr.write(
    `memory-sea-community mcp-http listening on http://${config.host}:${addr.port}/mcp\n`,
  );
  await new Promise((resolve) => {
    const shutdown = () => {
      server.close(() => resolve());
      server.closeAllConnections();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
