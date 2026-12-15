import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createDesk } from "../src/desk.mjs";
import { ordinaryStore, reviews } from "../src/review.mjs";
import { openSea, contextPacket } from "../src/store.mjs";
import { createStudioServer } from "../src/studio.mjs";
import { createMcpHttpServer } from "../src/mcp-http.mjs";
import { destination } from "../scripts/connect.mjs";
import { createInterface } from "node:readline";

test("the documented CLI boots a clean local instance without a model or preexisting token", {timeout:20000}, async t => {
  const home = mkdtempSync(join(tmpdir(),"studio fresh instance "));
  const cli = fileURLToPath(new URL("../sea.mjs",import.meta.url));
  const job = spawn(process.execPath, [cli,"studio"], { windowsHide:true,
    env:{...process.env, MEMORY_SEA_HOME:home, MEMORY_SEA_MCP_PORT:"0", MEMORY_SEA_STUDIO_PORT:"0",
      MEMORY_SEA_MCP_TOKEN:"", MEMORY_SEA_MCP_TOKEN_FILE:"", MEMORY_SEA_MODEL:"", MEMORY_SEA_GO:"0", OPENCODE_GO_API_KEY:""} });
  const exit = once(job,"close");
  t.after(async()=>{
    if (job.exitCode === null) job.kill();
    await exit;
    rmSync(home,{recursive:true,force:true,maxRetries:3});
  });
  let ui, mcp, log = "";
  const output = createInterface({input:job.stderr});
  for await (const line of output) {
    log += line;
    const entry = line.match(/^Studio (http:\/\/127\.0\.0\.1:\d+)  MCP (http:\/\/127\.0\.0\.1:\d+\/mcp)/);
    if (entry) { [,ui,mcp] = entry; break; }
  }
  assert.ok(ui && mcp);
  const token = readFileSync(join(home,"studio.token"),"utf8").trim();
  assert.equal(token.length,43);
  assert.equal(log.includes(token),false);
  const data = await fetch(ui+"/local/overview",{method:"POST",body:"{}",
    headers:{"content-type":"application/json",authorization:"Bearer "+token}});
  const meta = await data.json();
  assert.equal(meta.endpoint,mcp);
  assert.equal(meta.model.model,null);
  assert.equal(meta.total,0);
});

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), "sea-studio-"));
  let sea = openSea(dir);
  const seed = { id: "sample", source: "notebook", kind: "life", summary: "归档之前。🌊" };
  sea.import([seed]);
  t.after(() => { sea.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, sea, seed, store: ordinaryStore(sea), reopen() { sea.close(); return sea = openSea(dir); } };
}

function decision(queue) {
  const [{ ticket, digest }] = queue.list();
  return { ticket, digest, action: "approve" };
}

test("revision history is byte-exact across restart, revision-gated and excluded from search", async t => {
  const { sea, reopen, seed } = database(t);
  const old = sea.get(seed.id);
  const exact = "  更正后。第二段。\r\n\u00e9 e\u0301  \n";
  sea.correct(seed.id, exact);
  const second = sea.get(seed.id);
  assert.equal(second.summary,exact);
  assert.throws(() => sea.correct(seed.id, "wrong", 1), /version_changed/);
  sea.correct(seed.id, "第三版。", 2);
  const db = reopen();
  for (const before of [old, second]) {
    const span = db.edition(seed.id, before.rev);
    assert.deepEqual(Buffer.from(JSON.stringify(span)), Buffer.from(JSON.stringify(before)));
  }
  assert.equal(db.edition(seed.id, 3).summary, "第三版。");
  assert.equal((await db.search("归档")).results.length, 0);
  db.suppress(seed.id);
  assert.throws(() => db.edition(seed.id, 1), /not_found/);
  assert.throws(() => db.get(seed.id), /not_found/);
});

test("a corrupted stored edition is refused", t => {
  const { sea, seed, dir } = database(t);
  sea.correct(seed.id, "Next");
  const db = new DatabaseSync(join(dir, "memory.sqlite"));
  db.exec("UPDATE editions SET digest='bad'");
  db.close();
  assert.throws(() => sea.edition(seed.id, 1), /edition_corrupt/);
});

test("bounded legacy context includes a traceable hit beyond the original character limit", () => {
  const long = { id: "r", rev: 2, summary: "云".repeat(490) + "最后确认内容", source: "notebook" };
  const line = contextPacket([long], 360, "确认");
  assert.ok(line.length <= 360);
  assert.ok(JSON.parse(line).summary.includes("确认"));
  const ref = contextPacket([{ ...long, source: "x".repeat(400) }]);
  assert.deepEqual(JSON.parse(ref), { id: "r", rev: 2, partial: true });
});

test("a bearer cannot approve its own change or change its contents during verification", async t => {
  const { store } = database(t);
  let verified = 0;
  const q = reviews(store, async d => {
    verified++;
    assert.throws(() => { d.after = "modified"; });
    return true;
  });
  const input = { id: "sample", rev: 1, summary: "清晨开始记录。" };
  for (const extra of [{ confirmed:true }, { origin:"Studio" }, { action:"approve" }, { digest:"" }])
    assert.throws(() => q.propose({ ...input, ...extra }), /invalid_request/);
  assert.throws(() => q.propose({ ...input, rev:2 }), /version_changed/);
  for (const summary of ["", "a\u0000b", "a\u202eb", "\udc00", "c".repeat(601)])
    assert.throws(() => q.propose({ summary }), /invalid_text/);
  const proposal = q.propose(input);
  assert.equal(q.propose(input).ticket, proposal.ticket);
  assert.equal(q.size(), 1);
  const request = decision(q);
  await assert.rejects(q.decide({ ...request, digest: "other" }), /stale_proposal/);
  assert.equal(verified, 0);
  assert.equal(q.receipt({ticket:proposal.ticket}).state, "pending");
  const applied = await q.decide(request);
  assert.equal(applied.state, "applied");
  assert.equal(verified, 1);
  assert.equal(store.get(input.id).summary, input.summary);
  await assert.rejects(q.decide(request), /stale_proposal/);
  assert.deepEqual(q.receipt({ticket:proposal.ticket}), applied);
  assert.equal(verified, 1);
});

test("rejection, expiration, owner denial and verification races never commit", async t => {
  const { store, sea } = database(t);
  let now = 10, finish;
  const q = reviews(store, () => new Promise(resolve => { finish = resolve; }), () => now);
  const original = { id: "sample", rev: 1, summary: "change" };
  q.propose(original);
  const rejected = await q.decide({ ...decision(q), action: "reject" });
  assert.equal(rejected.state, "rejected");
  q.propose(original);
  const denied = q.decide(decision(q));
  await assert.rejects(q.decide(decision(q)), /busy/);
  finish(false);
  await assert.rejects(denied, /owner_required/);
  const expired = q.decide(decision(q));
  now += 600001;
  finish(true);
  assert.equal((await expired).state, "expired");
  assert.equal(store.get("sample").rev, 1);
  q.propose(original);
  const raced = q.decide(decision(q));
  sea.correct("sample", "intervening record");
  finish(true);
  assert.equal((await raced).state, "conflict");
  assert.equal(store.get("sample").summary, "intervening record");
  assert.equal(q.size(),0);
});

test("pending drafts are bounded and the approval is consumed even when publishing fails", async t => {
  const { store } = database(t);
  let attempts = 0;
  const q = reviews({...store, apply() { attempts++; throw Error("io"); }}, async () => true);
  for (let n = 0; n < 32; n++) q.propose({ summary: "item " + n });
  assert.throws(() => q.propose({summary:"overflow"}), /queue_full/);
  const req = decision(q);
  await assert.rejects(q.decide(req), /publish_failed/);
  await assert.rejects(q.decide(req), /stale_proposal/);
  assert.equal(q.receipt({ticket:req.ticket}).state,"failed");
  assert.equal(attempts, 1);
});

async function services(t) {
  const { store } = database(t);
  const token = randomBytes(32).toString("base64url");
  const desk = createDesk(store, { verify: async () => true });
  const agent = createMcpHttpServer(desk, { token, sessions:true, loopback:true });
  const ui = createStudioServer(desk, { token, endpoint:"synthetic" });
  const base = srv => "http://127.0.0.1:" + srv.address().port;
  for (const srv of [agent, ui]) {
    srv.listen(0,"127.0.0.1");
    await once(srv, "listening");
    t.after(() => {srv.close(); srv.closeAllConnections();});
  }
  const call = async (srv, path, data, headers={}) => fetch(base(srv)+path, {
    method:data === undefined ? "GET" : "POST", redirect:"error",
    headers: { "content-type":"application/json", authorization:"Bearer " + token, ...headers },
    body:JSON.stringify(data)
  });
  return { agent, ui, token, store, call, base };
}

test("the HTTP and MCP listeners expose no decision, raw ticket redemption or history endpoint", async t => {
  const { agent, ui, token, call, store } = await services(t);
  const spec = await (await call(agent, "/v1")).json();
  assert.deepEqual(spec.tools.map(t => t.name), ["memory_search","memory_context","memory_get","memory_propose","memory_receipt"]);
  assert.equal((await call(agent,"/v1",undefined,{authorization:""})).status,401);
  assert.equal((await call(agent,"/v1?token=invalid")).status,404);
  assert.equal((await call(agent,"/v1",undefined,{origin:"null"})).status,403);
  assert.equal((await call(agent,"/v1/memory_propose",{summary:"a".repeat(140000)})).status,413);
  assert.equal((await call(agent,"/v1/memory_get",{id:"not-active"})).status,404);
  assert.equal((await call(agent,"/v1/memory_get",{id:"sample",rev:2})).status,409);
  const request = {query:"New"};
  const packet = await (await call(agent,"/v1/memory_context",request)).json();
  const replay = () => call(agent,"/v1/memory_search",{...request,...packet.replay});
  assert.equal((await replay()).status,200);
  const submission = await (await call(agent, "/v1/memory_propose", {summary:"New text"})).json();
  const route = "/local/pending", first = (await (await call(ui, route,{})).json())[0];
  assert.equal(first.origin, "Harness");
  assert.equal(first.ticket, submission.ticket);
  const approval = {ticket:submission.ticket, digest:first.digest, action:"approve"};
  for (const path of [route,"/local/decide","/local/redeem","/v1/decide","/v1/edition","/v1/memory_approve"])
    assert.equal((await call(agent,path,approval)).status,404);
  const denied = await (await call(agent, "/mcp", { jsonrpc:"2.0", id:42, method:"tools/call",
    params:{ name:"decide",arguments:approval } })).json();
  assert.equal(denied.result.isError,true);
  assert.equal(store.overview().total,1);
  for (const hs of [{ origin:"https://foreign.invalid" }, { "sec-fetch-site":"cross-site" }, { "x-forwarded-for":"127.0.0.1" }])
    assert.equal((await call(ui,"/local/decide",approval,hs)).status,403);
  const ticket = await (await call(ui,"/local/ticket",{})).json();
  const { session } = await (await call(ui,"/local/redeem",ticket,{authorization:""})).json();
  assert.ok(session && !session.includes(token));
  assert.equal((await call(ui,"/local/redeem",ticket)).status,401);
  const browser = {authorization:"Bearer "+session};
  assert.equal((await call(agent,"/v1",undefined,browser)).status,401);
  assert.equal((await (await call(ui,"/local/decide",approval,browser)).json()).state,"applied");
  assert.equal(store.overview().total,2);
  assert.equal((await replay()).status,409);
  assert.equal((await call(ui,"/local/decide",approval,browser)).status,409);
  assert.equal((await call(ui,"/local/logout",{},browser)).status,200);
  assert.equal((await call(ui,route,{},browser)).status,401);
  const page = await call(ui, "/", undefined, {authorization:""});
  assert.match(page.headers.get("content-security-policy"),/frame-ancestors 'none'/);
  assert.equal((await page.text()).includes(token),false);
});

test("a stdio-only Harness can initialize, read and propose with a credential outside argv", async t => {
  for (const url of ["http://example.com/mcp","http://localhost:8790/local/decide","https://a.invalid/mcp?k=x","https://a@b.invalid/mcp"])
    assert.throws(() => destination(url));
  const { agent, token, base, store } = await services(t);
  const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/connect.mjs",import.meta.url)),base(agent)+"/mcp"],
    { env: { ...process.env, MEMORY_SEA_MCP_TOKEN:token }, windowsHide:true });
  let text = "", log = "";
  child.stdout.on("data", d => text += d);
  child.stderr.on("data", d => log += d);
  const exited = once(child, "close");
  const calls = [
    { id:1,method:"initialize",params:{protocolVersion:"2025-11-25"} },
    { method:"notifications/initialized" },
    { id:2,method:"tools/list" },
    { id:3,method:"tools/call", params:{name:"memory_get",arguments:{id:"sample"}} },
    { id:4,method:"tools/call", params:{name:"memory_propose",arguments:{summary:"Queued only."}} }
  ];
  child.stdin.end(calls.map(req => JSON.stringify({jsonrpc:"2.0", ...req})).join("\n")+"\n");
  assert.equal((await exited)[0],0);
  assert.equal((text+log).includes(token),false);
  const messages = text.trim().split("\n").map(line=>JSON.parse(line));
  assert.deepEqual(messages.map(m=>m.id),[1,2,3,4]);
  assert.equal(messages[1].result.tools.length,5);
  assert.equal(JSON.parse(messages[2].result.content[0].text).id,"sample");
  assert.equal(JSON.parse(messages[3].result.content[0].text).state,"pending");
  assert.equal(store.overview().total,1);
});
