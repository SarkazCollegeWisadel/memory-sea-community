#!/usr/bin/env node
// Run only with a trusted checkout if passing a different project directory.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
const target = process.argv[2] ? pathToFileURL(resolve(process.argv[2],"src/store.mjs")) : new URL("../src/store.mjs",import.meta.url);
const { openSea } = await import(target);
const home = mkdtempSync(join(tmpdir(),"sea-bench-"));
const n = 10000;
const db = openSea(home, { now:()=>1800000000000, encode:()=>{throw Error("offline only");} });
try {
  const rows = Array.from({length:n},(_,i)=>({
    id:"m_"+String(i).padStart(6,"0"), kind:i%2?"life":"work", source:"mock/"+i%50,
    summary:["散步沿河出发","记录光线和影子","学习笔记","工地采样报告"][i%4]+" "+(i%627===0?"photometry ":"")+"obs"+i
  }));
  db.import(rows);
  db.suppress("m_000000");
  db.correct("m_000627","newvalue");
  db.retain("m_001254");
  for (const query of ["photometry","没有这个词zzzzz","工地采样报告","newvalue","obs3000"]) {
    const times = [], hash = createHash("sha256");
    for (let i=0; i<39; i++) {
      const start = performance.now();
      const data = await db.search(query,{keyword:true});
      if (i>=4) times.push(performance.now()-start);
      hash.update(JSON.stringify(data.results.map(({id,source,kind,score,summary,tier})=>[id,source,kind,score,summary,tier])));
    }
    times.sort((a,b)=>a-b);
    console.log(JSON.stringify({query,n,median:+times[17].toFixed(3),p95:+times[33].toFixed(3),hash:hash.digest("hex").slice(0,16)}));
  }
} finally {
  db.close();
  rmSync(home,{recursive:true,force:true});
}
