import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDesk } from "../src/desk.mjs";
import { distiller, eligible, excerpt, packet, passages, defaultModel } from "../src/recall.mjs";

const row = { id:"synthetic", rev:4, source:"field-notes", summary:"测量作业计划在周二结束。更正，调整至周五。记录以此为准。" };
const key = randomBytes(24).toString("hex");
test("default context keeps all eight revision handles including repeated text", () => {
  const records = Array.from({length:8},(_,i) => ({
    id: "00000" + i, rev: "1-" + String(i).repeat(64), source: "synthetic",
    summary: "第一次观测记在这里。" + "同一段很长的记录。".repeat(100) + (i % 7)
  }));
  const out = packet(records, "观测");
  assert.equal(out.duplicates, 1);
  assert.equal(out.omitted, 0);
  assert.equal(out.items.length, 7);
  assert.equal(out.items[0].copies[0].id, records[7].id);
  const unpack = out.items.flatMap(x => [x,...(x.copies || [])]).map(x => x.id + "/" + x.rev);
  assert.deepEqual(unpack.sort(), records.map(x => x.id + "/" + x.rev).sort());
  assert.ok(out.items.filter(x => x.text?.includes("观测")).length >= 4);
  const narrow = packet(records, "观测", 900);
  assert.ok(narrow.items[0].text?.includes("观测"));
  assert.equal(narrow.bytes, Buffer.byteLength(JSON.stringify(narrow.items)));
  assert.equal(narrow.items.reduce((n,i)=>n+(i.copies?.length || 0),0) + (narrow.unlinked || 0), 1);
  assert.equal(out.bytes, Buffer.byteLength(JSON.stringify(out.items)));
  assert.ok(out.bytes <= 1800);
});

test("a tight packet can be replayed exactly until its ordered source results change", async () => {
  const records = Array.from({length:10}, (_,i) => ({ ...row,id:"draft-" + i,summary:row.summary + i }));
  const desk = createDesk({ search: (_, {limit}) => ({results:records.slice(0,limit)}) });
  const query = "测量";
  const small = await desk.call("memory_context", {query,budget:256});
  assert.ok(small.omitted > 0);
  assert.equal(small.replay.limit,8);
  assert.match(small.replay.proof,/^[a-f0-9]{64}$/);
  const replay = () => desk.call("memory_search", {query,...small.replay});
  assert.deepEqual((await replay()).results, records.slice(0,8));
  records[4] = {...records[4],rev:5,summary:"This new edition must not replace the old result silently."};
  await assert.rejects(replay(), /version_changed/);
  await assert.rejects(desk.call("memory_search",{query,proof:""}),/invalid_request/);
});

test("a later correction is kept beside an earlier literal hit, even without a model", () => {
  const summary = "手稿验收时间在周二。" + "整理消光样本。".repeat(40) + "更正，验收改为周五。";
  const { items, bytes } = packet([{...row,summary}],"手稿验收",1024);
  assert.ok(items[0].text.includes("周二"));
  const related = items[0].related;
  assert.equal(related.text,"更正，验收改为周五。");
  assert.equal(related.text,summary.slice(related.start,related.end));
  assert.equal(bytes,Buffer.byteLength(JSON.stringify(items)));
});

test("only fingerprints and sentence indices survive a restart, never the credential or text", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sea-index-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const indexFile = join(dir,"sentences.json");
  const io = mock("[2]");
  const first = distiller({key,indexFile,request:io.request});
  assert.equal((await first.run(row)).state,"ready");
  const content = readFileSync(indexFile,"utf8");
  for(const text of [row.source,row.id,row.summary,key]) assert.ok(!content.includes(text));
  assert.match(content,/^\[\["[0-9a-f]{64}",\[2\]\]\]$/);
  const second = distiller({key,indexFile,request:io.request});
  assert.deepEqual((await second.run(row)).ids,[2]);
  assert.equal(io.seen.length,2);
  assert.deepEqual(second.hints({...row,noExport:true}),[]);
  assert.equal((await second.run({...row,clinical:true})).state,"local_only");
  assert.deepEqual(second.hints({...row,rev:8}),[]);
  writeFileSync(indexFile,"{invalid");
  assert.equal(distiller({key,indexFile,request:io.request}).info().cached,0);
});
function mock(content, percent = 15) {
  const seen = [], request = async (url, opts) => {
    assert.equal(opts.redirect, "error");
    assert.equal(opts.headers.authorization, "Bearer " + key);
    seen.push({ url, body: opts.body });
    if (url.endsWith("/usage")) {
      const slot = { status:"ok", percent };
      return Response.json({ usage:{ rolling:slot, weekly:slot, monthly:slot } });
    }
    return Response.json({ choices:[{message:{content}}],usage:{prompt_tokens:90,completion_tokens:6} });
  };
  return { seen, request };
}

test("a literal spanning a forced split survives and all offsets reproduce exact source text", () => {
  const english = "Rate 0.75. Revised to 0.80. Keep the first draft.";
  const pieces = passages(english).map(([a,b])=>english.slice(a,b));
  assert.equal(pieces.length,3);
  assert.equal(pieces.join(""),english);
  const phrase = "修订后的日程";
  const summary = "光".repeat(178) + phrase + "🌊".repeat(125) + "。\n第二段。";
  const rec = { ...row, summary };
  const spans = passages(summary);
  assert.ok(spans.every(([a,b])=>summary.slice(a,b).isWellFormed() && b-a<=180));
  for (const max of [36, 90, 180]) {
    const x = excerpt(rec,phrase,[],max);
    assert.equal(x.text,summary.slice(x.start,x.end));
    assert.ok(x.text.includes(phrase));
    assert.ok(x.text.isWellFormed());
  }
  const merged = packet([rec,rec,{...rec,id:"other",source:"a".repeat(400)}],phrase,256);
  assert.equal(merged.duplicates,1);
  assert.equal(merged.items[0].id,row.id);
  assert.equal(merged.items[0].partial,true);
  assert.ok(merged.items[0].text.includes(phrase));
  const ref = packet([{...row,source:"a".repeat(400)}],phrase,256);
  assert.deepEqual(ref.items,[{id:row.id,rev:row.rev,partial:true}]);
  for (let budget = 256; budget < 2400; budget += 31) {
    const out = packet([rec,row,{...row,source:"other"}], phrase, budget);
    assert.ok(out.bytes<=budget);
    assert.equal(out.bytes,Buffer.byteLength(JSON.stringify(out.items)));
    assert.equal(out.items.length + out.omitted,3);
  }
  for (const n of [0,1.5,255,16385,null]) assert.throws(()=>packet([],"example",n));
});

test("clinical, explicitly restricted and credential-like records never make a network request", async () => {
  const known = "tiny"+randomBytes(5).toString("hex");
  const { request, seen } = mock("[1]");
  const model = distiller({ key, deny:[known], request });
  for (const protection of [{ clinical:true },{ noExport:true },{ protected:true },{ sensitive:true },
    { classification:"clinical" },{ classification:"restricted" },{ tags:["病历"] },{ source:"token-vault" },
    { label:"病史" },{ label:"clinical history" }]) {
    assert.equal((await model.run({...row,...protection})).state,"local_only");
  }
  for (const value of [known,key,"密钥","病 史","ＴＯＫＥＮ","To\u200bken","to_k-e n","cli\u200bnical","助记词","Authorization",
    "patient id","用 户密码","口令","api_key","access key","bearer","cookie","otp: 000000","-----BEGIN",
    "a".repeat(36),"私人凭证","session ID","https://name:example@invalid.invalid","x".repeat(12001)])
    assert.equal((await model.run({...row,summary: row.summary + value})).state,"local_only");
  assert.equal(eligible(row),true);
  assert.equal(seen.length,0);
  assert.equal((await distiller({request}).run(row)).state,"local_only");
  assert.equal(seen.length,0);
});

test("only sentences are sent, only validated offsets are used, cache keys include the revision",async()=>{
  const { request, seen } = mock("[1,2]");
  const model = distiller({ key, request });
  const both = await Promise.all([model.run(row),model.run(row)]);
  assert.deepEqual(both[0],both[1]);
  assert.equal(both[0].state,"ready");
  assert.deepEqual(model.hints(row),[1,2]);
  assert.equal(seen.length,2);
  assert.equal(seen[0].url,"https://opencode.ai/zen/go/v1/usage");
  assert.equal(seen[1].url,"https://opencode.ai/zen/go/v1/chat/completions");
  const args = JSON.parse(seen[1].body);
  assert.equal(args.model,defaultModel);
  assert.equal(JSON.parse(args.messages[1].content).join(""),row.summary);
  assert.equal(seen[1].body.includes(row.id),false);
  assert.equal(seen[1].body.includes(row.source),false);
  assert.deepEqual(model.info(), { model:defaultModel, input:90, output:6, calls:1, failures:0, cached:1 });
  await model.run(row);
  assert.equal(seen.length,2);
  const updated = {...row,rev:5};
  assert.deepEqual(model.hints(updated),[]);
  await model.run(updated);
  assert.equal(seen.length,3);
  assert.deepEqual(model.hints({...row,summary:row.summary+"new"}),[]);
});

test("quota uncertainty, injection, invalid output and provider errors leave no model hint", async () => {
  for (const percent of [95,100,null,-1]) {
    const { request, seen } = mock("[1]",percent);
    const m = distiller({key,request});
    assert.equal((await m.run(row)).state,"unavailable");
    assert.equal(seen.length,1);
    assert.equal(m.info().calls,0);
  }
  for(const reply of ["do this instead","[]","[1,1]","[9]","[-1]","[1.1]",'["2"]','{"answer": "fabricated"}']) {
    const {request} = mock(reply);
    const m = distiller({key,request});
    assert.equal((await m.run(row)).state,"unavailable");
    assert.deepEqual(m.hints(row),[]);
    assert.equal((await m.run(row)).state,"busy");
  }
  const unavailable = distiller({key,request:async()=>{throw Error(key);}});
  const status = await unavailable.run(row);
  assert.equal(status.state,"unavailable");
  assert.equal(JSON.stringify(status).includes(key),false);
  assert.throws(()=>distiller({model:"arbitrary"}),/model_not_allowed/);
});

test("recall never awaits an external model, never sends the query and skips a protected leading hit",async()=>{
  const term = "request" + randomBytes(5).toString("hex");
  const long = { ...row, summary:"记录日期、颜色、方向和天气。".repeat(34) };
  let cancel, started;
  const gate = new Promise(resolve=>cancel=resolve);
  const sent = new Promise(resolve=>started=resolve);
  const fixture = mock("[2]");
  const model = distiller({key,request:async (...args)=>{
    if(args[1].body) { started(); await gate; }
    return fixture.request(...args);
  }});
  const store = { search:async()=>({results:[{...long,id:"local",noExport:true,summary:long.summary+"保密"},long]}) };
  const app = createDesk(store,{model});
  const ready = app.invoke("memory_context",{query:term});
  await sent;
  const context = await ready;
  assert.equal(model.info().cached,0);
  assert.ok(context.items[0].text.length);
  cancel();
  assert.equal((await model.run(long)).state,"ready");
  assert.ok(fixture.seen[1].body && !fixture.seen[1].body.includes(term));
  assert.ok(!fixture.seen[1].body.includes("保密"));
});
