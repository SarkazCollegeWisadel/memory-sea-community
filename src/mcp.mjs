import { createInterface } from "node:readline";
import { contextPacket } from "./store.mjs";

export const MCP_SERVER_INFO = Object.freeze({
  name: "memory-sea-community",
  version: "0.3.0",
});

export const SUPPORTED_PROTOCOLS = Object.freeze([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);

export const MCP_TOOLS = Object.freeze([
  {
    name: "memory_search",
    description: "Search ordinary memory summaries and source references.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_context",
    description:
      "Return a bounded packet of relevant memory summaries and source references.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
]);

export async function handleMcpRequest(sea, req) {
  if (!req || typeof req !== "object" || Array.isArray(req) || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  }
  if (req.id === undefined) return null;
  if (typeof req.id !== "string" && !Number.isSafeInteger(req.id)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid id" } };
  }
  const respond = (result) => ({ jsonrpc: "2.0", id: req.id, result });
  if (req.method === "initialize") {
    return respond({
      protocolVersion: SUPPORTED_PROTOCOLS.includes(req.params?.protocolVersion)
        ? req.params.protocolVersion
        : SUPPORTED_PROTOCOLS.at(-1),
      serverInfo: sea.serverInfo || MCP_SERVER_INFO,
      capabilities: { tools: {} },
    });
  }
  if (req.method === "ping") return respond({});
  if (req.method === "tools/list") return respond({ tools: sea.tools ? await sea.tools() : MCP_TOOLS });
  if (req.method === "tools/call" && sea.call) {
    try {
      const output = await sea.call(req.params?.name, req.params?.arguments ?? {});
      return respond({ content: [{ type: "text", text: JSON.stringify(output) }], isError: false });
    } catch (err) {
      const code = err.status && /^[a-z_]+$/.test(err.message) ? err.message : "request_failed";
      return respond({ content: [{ type: "text", text: code }], isError: true });
    }
  }
  if (
    req.method === "tools/call" &&
    MCP_TOOLS.some((t) => t.name === req.params?.name)
  ) {
    try {
      const hits = await sea.search(req.params.arguments?.query);
      const text =
        req.params.name === "memory_context"
          ? contextPacket(hits.results, 360, req.params.arguments.query)
          : JSON.stringify(hits);
      return respond({ content: [{ type: "text", text }] });
    } catch {
      return respond({
        isError: true,
        content: [
          {
            type: "text",
            text: "Invalid request or local search unavailable.",
          },
        ],
      });
    }
  }
  return {
    jsonrpc: "2.0",
    id: req.id,
    error: { code: -32601, message: "Method or tool not found" },
  };
}

export async function serveMcp(sea) {
  const send = (message) =>
    process.stdout.write(JSON.stringify(message) + "\n");
  for await (const line of createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    const reply = await handleMcpRequest(sea, req);
    if (reply !== null) send(reply);
  }
}
