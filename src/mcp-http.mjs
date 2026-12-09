import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { handleMcpRequest } from "./mcp.mjs";

const MAX_BODY_BYTES = 128 * 1024;
const TOKEN_PATTERN = /^[\x21-\x7e]{8,256}$/;

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function normalizeHostname(rawHost) {
  if (typeof rawHost !== "string") return "";
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 ? trimmed.slice(0, end + 1) : "";
  }
  const colon = trimmed.indexOf(":");
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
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

function writeJson(res, statusCode, payload, extraHeaders = {}) {
  const headers = {
    "cache-control": "no-store",
    ...(payload === undefined ? {} : { "content-type": "application/json; charset=utf-8" }),
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  res.end(payload === undefined ? undefined : JSON.stringify(payload));
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error("Payload too large");
      err.code = "BODY_TOO_LARGE";
      throw err;
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createMcpHttpServer(sea, config) {
  if (!config || !TOKEN_PATTERN.test(config.token || "")) {
    throw new Error("Invalid MCP HTTP configuration: token is required.");
  }
  const expectedDigest = sha256(config.token);
  const allowedHosts = new Set(
    (config.allowedHosts || ["127.0.0.1", "localhost", "[::1]"]).map(normalizeHostname).filter(Boolean),
  );

  const server = createServer(async (req, res) => {
    const reqHost = normalizeHostname(req.headers.host);
    const origin = req.headers.origin;
    const secFetchSite = typeof req.headers["sec-fetch-site"] === "string"
      ? req.headers["sec-fetch-site"].trim().toLowerCase()
      : "";

    if (!allowedHosts.has(reqHost) || origin !== undefined || (secFetchSite && secFetchSite !== "none")) {
      writeJson(res, 403, { error: "forbidden_host_or_origin" });
      return;
    }

    const url = new URL(req.url || "/", `http://${reqHost || "127.0.0.1"}`);
    if (url.pathname === "/health" && req.method === "GET") {
      writeJson(res, 200, {
        ok: true,
        service: "memory-sea-community-mcp",
        transport: "streamable-http",
        mode: "read-only",
      });
      return;
    }

    const authHeader = String(req.headers.authorization || "");
    const match = /^Bearer\s+([\x21-\x7e]{8,256})$/.exec(authHeader);
    if (!match || !timingSafeEqual(sha256(match[1]), expectedDigest)) {
      writeJson(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
      return;
    }

    if (url.pathname !== "/mcp") {
      writeJson(res, 404, { error: "not_found" });
      return;
    }
    if (req.method === "DELETE") {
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
      const reply = await handleMcpRequest(sea, payload);
      if (reply === null) {
        writeJson(res, 202);
        return;
      }
      writeJson(res, reply.error?.code === -32600 ? 400 : 200, reply);
    } catch (error) {
      if (error?.code === "BODY_TOO_LARGE") {
        writeJson(res, 413, { error: "payload_too_large" }, { connection: "close" });
        return;
      }
      if (error instanceof SyntaxError) {
        writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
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
