#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { openSea, contextPacket } from "./src/store.mjs";
import { serveMcp } from "./src/mcp.mjs";
import { archive } from "./src/archive.mjs";

const [command, ...args] = process.argv.slice(2);
const usage =
  "Commands: import FILE | index | search QUERY [--keyword] | inject QUERY | learn ID EVENT | retain ID | correct ID SUMMARY | suppress ID | archive add ID clinical/private FILE | archive restore ID REV NEW_FILE | mcp";
if (!command || command === "--help") {
  console.log(usage);
} else {
  const sea = openSea(
    path.resolve(process.env.MEMORY_SEA_HOME || ".memory-sea"),
  );
  try {
    let result;
    switch (command) {
      case "import":
        result = sea.import(JSON.parse(await readFile(args[0], "utf8")));
        break;
      case "index":
        result = await sea.index();
        break;
      case "archive":
        result = archive(
          path.resolve(process.env.MEMORY_SEA_HOME || ".memory-sea"),
          args,
        );
        break;
      case "search":
        result = await sea.search(
          args.filter((a) => a !== "--keyword").join(" "),
          { keyword: args.includes("--keyword") },
        );
        break;
      case "inject":
        result = {
          context: contextPacket((await sea.search(args.join(" "))).results),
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
      default:
        throw Error(usage);
    }
    if (result !== undefined) console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    sea.close();
  }
}
