import { createInterface } from "node:readline";
import { contextPacket } from "./store.mjs";

export async function serveMcp(sea) {
  const send = (message) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const tools = [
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
  ];
  for await (const line of createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      send({ id: null, error: { code: -32600, message: "Invalid request" } });
      continue;
    }
    if (req.id === undefined) continue;
    const respond = (result) => send({ id: req.id, result });
    if (req.method === "initialize") {
      const supported = [
        "2024-11-05",
        "2025-03-26",
        "2025-06-18",
        "2025-11-25",
      ];
      respond({
        protocolVersion: supported.includes(req.params?.protocolVersion)
          ? req.params.protocolVersion
          : supported.at(-1),
        serverInfo: { name: "memory-sea-community", version: "0.1.0-alpha.1" },
        capabilities: { tools: {} },
      });
    } else if (req.method === "ping") respond({});
    else if (req.method === "tools/list") respond({ tools });
    else if (
      req.method === "tools/call" &&
      tools.some((t) => t.name === req.params?.name)
    ) {
      try {
        const hits = await sea.search(req.params.arguments?.query);
        const text =
          req.params.name === "memory_context"
            ? contextPacket(hits.results)
            : JSON.stringify(hits);
        respond({ content: [{ type: "text", text }] });
      } catch {
        respond({
          isError: true,
          content: [
            {
              type: "text",
              text: "Invalid request or local search unavailable.",
            },
          ],
        });
      }
    } else
      send({
        id: req.id,
        error: { code: -32601, message: "Method or tool not found" },
      });
  }
}
