import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
test("fresh CLI import, MCP handshake, tool list and search survive separate processes", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "sea-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const run = (args, input) => {
    const r = spawnSync(process.execPath, ["sea.mjs", ...args], {
      cwd,
      input,
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, MEMORY_SEA_HOME: root },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  assert.equal(JSON.parse(run(["import", "examples/memories.json"])).added, 3);
  const methods = [
    ["initialize", { protocolVersion: "2025-06-18" }],
    ["tools/list", {}],
    ["tools/call", { name: "memory_search", arguments: { query: "学习台" } }],
  ];
  const lines = run(
    ["mcp"],
    methods
      .map(([method, params], id) =>
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      )
      .join("\n") + "\n",
  )
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(lines[0].result.protocolVersion, "2025-06-18");
  assert.equal(lines[1].result.tools.length, 2);
  assert.equal(
    JSON.parse(lines[2].result.content[0].text).results[0].id,
    "desk",
  );
});
