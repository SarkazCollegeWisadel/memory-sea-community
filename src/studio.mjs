import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { resolve } from "node:path";
import { bearer, createMcpHttpServer, readJsonBody, writeJson } from "./mcp-http.mjs";
import { createDesk } from "./desk.mjs";
import { ordinaryStore } from "./review.mjs";
import { distiller } from "./recall.mjs";

const nonce = () => randomBytes(32).toString("base64url");
const types = new Map([
  ["/", "text/html; charset=utf-8"], ["/app.js", "text/javascript; charset=utf-8"],
  ["/studio.css", "text/css; charset=utf-8"], ["/shore.webp", "image/webp"],
  ["/mark.svg", "image/svg+xml"]
]);

// The owner UI is never mounted on the MCP listener, even on loopback.
export function createStudioServer(desk, { token, endpoint }) {
  const auth = bearer(token), tickets = new Map(), sessions = new Map();
  const files = new Map([...types.keys()].map(route => [route,
    readFileSync(new URL("../web" + (route === "/" ? "/index.html" : route), import.meta.url))]));
  const server = createServer(async (req, res) => {
    const port = req.socket.localPort, host = req.headers.host;
    const origin = req.headers.origin, site = req.headers["sec-fetch-site"];
    res.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cache-Control", "no-store");
    if (req.socket.remoteAddress !== "127.0.0.1" || !["127.0.0.1:" + port, "localhost:" + port].includes(host) ||
        (origin !== undefined && origin !== "http://" + host) ||
        (site && site !== "same-origin" && site !== "none" &&
          !(req.method === "GET" && req.url === "/" && req.headers["sec-fetch-mode"] === "navigate")) ||
        req.headers.forwarded || req.headers["x-forwarded-for"]) return writeJson(res, 403, { error: "forbidden" });
    if (req.method === "GET" && files.has(req.url)) {
      res.writeHead(200, { "content-type": types.get(req.url) });
      return res.end(files.get(req.url));
    }
    if (req.method !== "POST" || !/^\/local\/[a-z_]+$/.test(req.url)) return writeJson(res, 404);
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) return writeJson(res, 415);
    const action = req.url.slice(7), time = Date.now();
    for (const jar of [tickets, sessions]) for (const [k, expiry] of jar) if (expiry <= time) jar.delete(k);
    try {
      if (action === "redeem") {
        const payload = await readJsonBody(req);
        if (!tickets.delete(payload?.ticket)) return writeJson(res, 401);
        const session = nonce();
        if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
        sessions.set(session, time + 8 * 3600000);
        return writeJson(res, 200, { session });
      }
      const key = /^Bearer ([\w-]+)$/.exec(req.headers.authorization || "")?.[1];
      if (!auth(req) && !sessions.has(key)) return writeJson(res, 401, { error: "unauthorized" });
      if (action === "ticket" && auth(req) && !site && !origin) {
        if (tickets.size >= 8) tickets.delete(tickets.keys().next().value);
        const ticket = nonce();
        tickets.set(ticket, time + 30000);
        return writeJson(res, 200, { ticket });
      }
      if (action === "logout") { sessions.delete(key); return writeJson(res, 200, {}); }
      const args = await readJsonBody(req);
      const result = await desk.invoke(action, args, true);
      if (action === "overview") result.endpoint = endpoint;
      writeJson(res, 200, result);
    } catch (e) {
      if (e.code === "BODY_TOO_LARGE") return writeJson(res, 413, {}, { connection: "close" });
      const known = ["invalid_request", "not_found", "version_changed", "publication_not_ready"].includes(e.message);
      const error = (e.status || known) && /^[a-z_]+$/.test(e.message) ? e.message : "request_failed";
      writeJson(res, e.status || (known ? 409 : 400), { error });
    }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  return server;
}

export async function startStudio(sea, config, env = process.env) {
  const model = distiller({ key: env.MEMORY_SEA_GO === "1" ? env.OPENCODE_GO_API_KEY : "",
    indexFile: resolve(env.MEMORY_SEA_HOME || ".memory-sea","sentences.json"),
    deny: [config.token], model: env.MEMORY_SEA_MODEL || undefined });
  const desk = createDesk(ordinaryStore(sea), { model });
  const agent = createMcpHttpServer(desk, { ...config, loopback: true });
  const port = Number(env.MEMORY_SEA_STUDIO_PORT || 8795);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw Error("invalid_studio_port");
  let ui;
  try {
    agent.listen(config.port, "127.0.0.1");
    await once(agent, "listening");
    ui = createStudioServer(desk, { token: config.token, endpoint: "http://127.0.0.1:" + agent.address().port + "/mcp" });
    ui.listen(port, "127.0.0.1");
    await once(ui, "listening");
    process.stderr.write("Studio http://127.0.0.1:" + ui.address().port + "  MCP http://127.0.0.1:" + agent.address().port + "/mcp\n");
    await new Promise(done => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
  } finally {
    for (const server of [ui, agent]) { server?.close(); server?.closeAllConnections(); }
  }
}
