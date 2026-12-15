#!/usr/bin/env node
// A newline-delimited stdio client for Harnesses without HTTP transport.
// No command-line credential, redirects, browser cookies, or agent-supplied target.
import { createInterface } from "node:readline";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function destination(input = "http://127.0.0.1:8790/mcp") {
  const url = new URL(input);
  const local = ["127.0.0.1","localhost","[::1]"].includes(url.hostname);
  const tail = /^100\.(?:6[4-9]|[78]\d|9\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/mcp" ||
      !(url.protocol === "https:" || (url.protocol === "http:" && (local || tail))))
    throw Error("invalid_endpoint");
  return url;
}

export async function connect(endpoint, token) {
  const target = destination(endpoint);
  if (typeof token !== "string" || !/^[\x21-\x7e]{8,256}$/.test(token)) throw Error("missing_token");
  const headers = { authorization: "Bearer " + token, "content-type": "application/json",
    accept: "application/json, text/event-stream" };
  const send = (method, body) => fetch(target, { method, body, headers, redirect: "error",
    cache: "no-store", signal: AbortSignal.timeout(method === "DELETE" ? 3000 : 100000) });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of input) {
      let request, reply;
      try {
        request = JSON.parse(line);
        if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") throw Error();
        const res = await send("POST", line);
        if (!res.ok) { await res.body?.cancel(); throw Error(); }
        const id = res.headers.get("mcp-session-id");
        if (request.method === "initialize" && id) headers["mcp-session-id"] = id;
        if (res.status === 202) continue;
        reply = await res.json();
        if (reply?.jsonrpc !== "2.0" || reply.id !== request.id) throw Error();
      } catch {
        if (request?.method && request.id === undefined) continue;
        reply = { jsonrpc: "2.0", id: request?.id ?? null,
          error: { code: -32000, message: "Memory Sea request failed. Check service, endpoint and credential." } };
      }
      if (!process.stdout.write(JSON.stringify(reply) + "\n")) await once(process.stdout, "drain");
    }
  } finally {
    if (headers["mcp-session-id"]) await send("DELETE").catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env, remote = process.argv[2];
    const file = env.MEMORY_SEA_MCP_TOKEN_FILE || (!remote &&
      path.resolve(env.MEMORY_SEA_HOME || ".memory-sea", "studio.token"));
    const token = env.MEMORY_SEA_MCP_TOKEN || (file && readFileSync(file, "utf8"));
    await connect(remote, token?.trim());
  } catch {
    process.stderr.write("Set a valid Memory Sea endpoint and MEMORY_SEA_MCP_TOKEN_FILE or MEMORY_SEA_MCP_TOKEN.\n");
    process.exitCode = 1;
  }
}
