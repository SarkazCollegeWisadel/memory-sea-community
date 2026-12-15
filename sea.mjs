#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { openSea, contextPacket } from "./src/store.mjs";
import { serveMcp } from "./src/mcp.mjs";
import { loadMcpHttpConfig, serveMcpHttp } from "./src/mcp-http.mjs";
import { archive } from "./src/archive.mjs";
import { snapshot } from "./src/snapshot-command.mjs";
import { startStudio } from "./src/studio.mjs";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

const [command, ...args] = process.argv.slice(2);
const usage =
  "Commands: studio | import FILE | index | search QUERY [--keyword] | inject QUERY | learn ID EVENT | retain ID | correct ID SUMMARY | edition ID REV | suppress ID | snapshot save NAME | snapshot list | snapshot verify NAME|all | snapshot restore NAME NEW_HOME | archive add ID clinical/private FILE | archive restore ID REV NEW_FILE | mcp | mcp-http";
if (!command || command === "--help") {
  console.log(usage);
} else {
  let sea;
  try {
    const httpConfig = command === "mcp-http" ? loadMcpHttpConfig() : null;
    const home = path.resolve(process.env.MEMORY_SEA_HOME || ".memory-sea");
    if (command !== "snapshot") sea = openSea(home);
    let result;
    switch (command) {
      case "snapshot":
        result = snapshot(home, args);
        break;
      case "studio": {
        const env = { ...process.env };
        if (!env.MEMORY_SEA_MCP_TOKEN && !env.MEMORY_SEA_MCP_TOKEN_FILE) {
          const file = path.join(home, "studio.token");
          mkdirSync(home, { recursive: true, mode: 0o700 });
          try { writeFileSync(file, randomBytes(32).toString("base64url"), { flag: "wx", mode: 0o600 }); }
          catch (e) { if (e.code !== "EEXIST") throw e; }
          env.MEMORY_SEA_MCP_TOKEN_FILE = file;
          process.stderr.write("Choose the token file in Studio: " + file + "\n");
        }
        await startStudio(sea, loadMcpHttpConfig(env), env);
        break;
      }
      case "edition":
        result = sea.edition(args[0], Number(args[1]));
        break;
      case "import":
        result = sea.import(JSON.parse(await readFile(args[0], "utf8")));
        break;
      case "index":
        result = await sea.index();
        break;
      case "archive":
        result = archive(home, args);
        break;
      case "search":
        result = await sea.search(
          args.filter((a) => a !== "--keyword").join(" "),
          { keyword: args.includes("--keyword") },
        );
        break;
      case "inject":
        result = {
          context: contextPacket((await sea.search(args.join(" "))).results, 360, args.join(" ")),
        };
        break;
      case "learn":
        result = sea.learn(args[0], args[1]);
        break;
      case "retain":
        result = sea.retain(args[0]);
        break;
      case "correct":
        result = sea.correct(args[0], args.slice(1).join(" "));
        break;
      case "suppress":
        result = sea.suppress(args[0]);
        break;
      case "mcp":
        await serveMcp(sea);
        break;
      case "mcp-http":
        await serveMcpHttp(sea, httpConfig);
        break;
      default:
        throw Error(usage);
    }
    if (result !== undefined) console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    sea?.close();
  }
}
