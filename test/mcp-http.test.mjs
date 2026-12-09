import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openSea } from "../src/store.mjs";
import { createMcpHttpServer, loadMcpHttpConfig } from "../src/mcp-http.mjs";

function rawRequest({ port, method = "POST", urlPath = "/mcp", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: urlPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("loadMcpHttpConfig fails closed without a valid token and supports token files", () => {
  assert.throws(() => loadMcpHttpConfig({}), /MEMORY_SEA_MCP_TOKEN/);
  assert.throws(() => loadMcpHttpConfig({ MEMORY_SEA_MCP_TOKEN: "short" }), /8-256/);

  const dir = mkdtempSync(path.join(os.tmpdir(), "memory-sea-http-cfg-"));
  try {
    const tokFile = path.join(dir, "mcp.token");
    const token = randomBytes(24).toString("base64url");
    writeFileSync(tokFile, `${token}\n`, "utf8");
    const cfg = loadMcpHttpConfig({
      MEMORY_SEA_MCP_TOKEN_FILE: tokFile,
      MEMORY_SEA_MCP_PORT: "9091",
      MEMORY_SEA_MCP_ALLOWED_HOSTS: "100.64.0.10,your-host.tailnet.ts.net:8791",
    });
    assert.equal(cfg.host, "127.0.0.1");
    assert.equal(cfg.port, 9091);
    assert.equal(cfg.token, token);
    assert.ok(cfg.allowedHosts.includes("100.64.0.10"));
    assert.ok(cfg.allowedHosts.includes("your-host.tailnet.ts.net"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("single-process Streamable HTTP MCP enforces guards and serves memory_search & memory_context", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "memory-sea-http-srv-"));
  const sea = openSea(dir);
  const fixtures = JSON.parse(
    readFileSync(new URL("../examples/memories.json", import.meta.url), "utf8"),
  );
  sea.import(fixtures);

  const token = randomBytes(24).toString("base64url");
  const server = createMcpHttpServer(sea, {
    host: "127.0.0.1",
    port: 0,
    token,
    allowedHosts: ["127.0.0.1", "localhost", "100.64.0.10"],
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const authHeaders = {
    host: `127.0.0.1:${port}`,
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };

  try {
    // 1. Health endpoint without auth
    const health = await rawRequest({
      port,
      method: "GET",
      urlPath: "/health",
      headers: { host: `127.0.0.1:${port}` },
    });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.text).ok, true);
    assert.equal(JSON.parse(health.text).mode, "read-only");

    // 2. Missing & wrong Bearer rejected 401
    const unauth = await rawRequest({
      port,
      headers: { host: `127.0.0.1:${port}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers["www-authenticate"], "Bearer");

    const badAuth = await rawRequest({
      port,
      headers: { ...authHeaders, authorization: "Bearer wrong-token-value" },
      body: "{}",
    });
    assert.equal(badAuth.status, 401);

    // 3. Disallowed Host and browser Origin / Sec-Fetch-Site rejected 403
    const badHost = await rawRequest({
      port,
      headers: { ...authHeaders, host: "evil.example:8790" },
      body: "{}",
    });
    assert.equal(badHost.status, 403);

    const badOrigin = await rawRequest({
      port,
      headers: { ...authHeaders, origin: "https://evil.example" },
      body: "{}",
    });
    assert.equal(badOrigin.status, 403);

    const badFetchSite = await rawRequest({
      port,
      headers: { ...authHeaders, "sec-fetch-site": "cross-site" },
      body: "{}",
    });
    assert.equal(badFetchSite.status, 403);

    // 4. Method guards & payload limit
    const getMcp = await rawRequest({
      port,
      method: "GET",
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` },
    });
    assert.equal(getMcp.status, 405);

    const delMcp = await rawRequest({
      port,
      method: "DELETE",
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` },
    });
    assert.equal(delMcp.status, 204);

    const tooLarge = await rawRequest({
      port,
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping", params: { pad: "x".repeat(140_000) } }),
    });
    assert.equal(tooLarge.status, 413);

    // 5. Full Streamable HTTP MCP lifecycle (including allowed tailnet Host)
    const init = await rawRequest({
      port,
      headers: { ...authHeaders, host: "100.64.0.10:8791" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      }),
    });
    assert.equal(init.status, 200);
    const initJson = JSON.parse(init.text);
    assert.equal(initJson.result.protocolVersion, "2025-11-25");
    assert.equal(initJson.result.serverInfo.name, "memory-sea-community");

    const notif = await rawRequest({
      port,
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notif.status, 202);

    const listed = await rawRequest({
      port,
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(listed.status, 200);
    const toolNames = JSON.parse(listed.text).result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ["memory_search", "memory_context"]);

    const searched = await rawRequest({
      port,
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "学习台" } },
      }),
    });
    assert.equal(searched.status, 200);
    const searchPayload = JSON.parse(JSON.parse(searched.text).result.content[0].text);
    assert.equal(searchPayload.results[0].id, "desk");

    const ctx = await rawRequest({
      port,
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_context", arguments: { query: "学习台" } },
      }),
    });
    assert.equal(ctx.status, 200);
    assert.match(JSON.parse(ctx.text).result.content[0].text, /examples\/study-desk\.md/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    sea.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
