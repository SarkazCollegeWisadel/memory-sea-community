import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync, existsSync, linkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import { openHistory } from '../src/version-archive.mjs';

function dir(t) {
  const root=mkdtempSync(join(tmpdir(),'sea-history-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
  return root;
}
const digest=b=>createHash('sha256').update(b).digest('hex');

test('one changed block grows by far less than one database, including files spanning index groups',t=>{
  const root=dir(t), archive=openHistory(root);
  const file=join(root,'source.db');
  const bytes=randomBytes(10*1024**2+217);
  bytes.fill(0,0,65536);
  const original=digest(bytes);
  try {
    writeFileSync(file,bytes);
    const first=archive.capture('v1',file);
    assert.equal(first.sha,original);
    assert.equal(first.bytes,bytes.length);
    const start=statSync(archive.file).size;
    bytes[129*65536+2]^=1;
    writeFileSync(file,bytes);
    const second=archive.capture('v2',file);
    assert.ok(second.stored < 160*1024);
    assert.ok(statSync(archive.file).size-start < 250*1024);
    assert.throws(()=>archive.capture('v1',file),/version_collision/);
    assert.equal(archive.capture('v2',file).sha,second.sha);
    writeFileSync(file,bytes.subarray(0,1000));
    archive.capture('v3',file);
    assert.equal(archive.verify('v3').bytes,1000);
    assert.equal(archive.list().length,3);
  } finally { archive.close(); }
  const reader=openHistory(root,{readOnly:true});
  try {
    const out=join(root,'copy');
    reader.restore('v2',out);
    assert.equal(digest(readFileSync(out)),digest(bytes));
    assert.throws(()=>reader.restore('v1',out),/exist/i);
    assert.equal(digest(readFileSync(out)),digest(bytes));
    reader.restore('v1',out+'1');
    assert.equal(digest(readFileSync(out+'1')),original);
    assert.throws(()=>reader.restore('missing',out+'2'),/unknown_version/);
    assert.equal(existsSync(out+'2'),false);
  } finally { reader.close(); }
});

test('compressed corruption, active SQLite sidecars and forged manifests never yield a restored database',t=>{
  const root=dir(t), file=join(root,'src.db'), output=join(root,'untrusted.db');
  writeFileSync(file,Buffer.alloc(75000,88));
  const a=openHistory(root);
  try {
    writeFileSync(file+'-wal','active');
    assert.throws(()=>a.capture('v1',file),/active_sidecar/);
    writeFileSync(file+'-wal','');
    const rec=a.capture('v1',file);
    assert.ok(rec.stored<400);
  } finally {a.close();}
  const corrupt=new DatabaseSync(a.file);
  corrupt.exec('UPDATE objects SET content=zeroblob(5) WHERE raw=65536');
  corrupt.close();
  const reader=openHistory(root,{readOnly:true});
  try {
    assert.throws(()=>reader.restore('v1',output),/integrity/);
    assert.equal(existsSync(output),false);
  }finally{reader.close();}
});

test('a malformed index or truncated root is rejected before installation',t=>{
  const root=dir(t),file=join(root,'sample');
  writeFileSync(file,randomBytes(32768));
  const a=openHistory(root);
  try {a.capture('v1',file);}finally{a.close();}
  const db=new DatabaseSync(a.file);
  db.exec('UPDATE snapshots SET roots=zeroblob(31)');db.close();
  const reader=openHistory(root,{readOnly:true});
  try {assert.throws(()=>reader.verify('v1'),/integrity/);} finally{reader.close();}
});

test('work buffers patch only changed regions and never write into an alias',t=>{
  const root=dir(t),a=openHistory(root),file=join(root,'unrelated.db');
  try {
    const b=randomBytes(5*65536+12);
    writeFileSync(file,b);
    a.capture('v1',file);
    b[80000]^=1;
    writeFileSync(file,b);
    a.capture('v2',file);
    const first=a.prepare('v1',0);
    assert.equal(first.written,b.length);
    const second=a.prepare('v2',0);
    assert.equal(second.written,65536);
    assert.equal(digest(readFileSync(second.output)),digest(b));
    assert.equal(a.prepare('v2',0).written,0);
    linkSync(file,join(root,'history-work-1.db'));
    assert.throws(()=>a.prepare('v1',1),/history_path_mismatch/);
    assert.equal(digest(readFileSync(file)),digest(b));
  } finally {a.close();}
});


test('named SQLite snapshots round trip with hidden records and history, never copying credentials',t=>{
  const root=dir(t),home=join(root,'original'),old=join(root,'first'),latest=join(root,'second');
  function run(folder,...args) {
    return spawnSync(process.execPath,[fileURLToPath(new URL('../sea.mjs',import.meta.url)),...args],{
      env:{...process.env,MEMORY_SEA_HOME:folder},windowsHide:true,encoding:'utf8'
    });
  }
  const records=join(root,'records.json');
  writeFileSync(records,JSON.stringify([{id:'a',kind:'work',summary:'First',source:'notes'},
    {id:'b',kind:'life',summary:'Second',source:'notes'}]));
  assert.equal(run(home,'import',records).status,0);
  writeFileSync(join(home,'studio.token'),'synthetic');
  const db=join(home,'memory.sqlite');
  const original=digest(readFileSync(db));
  assert.equal(run(home,'snapshot','save','initial').status,0);
  assert.equal(run(home,'correct','a','Updated').status,0);
  assert.equal(run(home,'suppress','b').status,0);
  const second=digest(readFileSync(db));
  assert.notEqual(run(home,'snapshot','save','initial').status,0);
  assert.equal(run(home,'snapshot','save','revised').status,0);
  assert.equal(JSON.parse(run(home,'snapshot','list').stdout).length,2);
  assert.equal(JSON.parse(run(home,'snapshot','verify','all').stdout).length,2);
  for(const [name,folder,expected] of [['initial',old,original],['revised',latest,second]]){
    const restored=run(home,'snapshot','restore',name,folder);
    assert.equal(restored.status,0,restored.stderr);
    assert.equal(digest(readFileSync(join(folder,'memory.sqlite'))),expected);
    assert.equal(existsSync(join(folder,'studio.token')),false);
  }
  assert.notEqual(run(home,'snapshot','restore','revised',old).status,0);
  assert.equal(digest(readFileSync(join(old,'memory.sqlite'))),original);
  assert.equal(JSON.parse(run(latest,'edition','a','1').stdout).summary,'First');
  assert.equal(JSON.parse(run(old,'edition','b','1').stdout).summary,'Second');
  assert.notEqual(run(latest,'edition','b','1').status,0);
  assert.equal(digest(readFileSync(db)),second);
  assert.notEqual(run(home,'snapshot','save','../../bad').status,0);
  assert.notEqual(run(home,'snapshot','restore','nope',join(root,'nope')).status,0);
  assert.equal(existsSync(join(root,'nope')),false);
});

test('unrelated SQLite files are never modified',t=>{
  const root=dir(t),file=join(root,'history.db');
  const db=new DatabaseSync(file);db.exec('CREATE TABLE elsewhere(id INTEGER PRIMARY KEY)');db.close();
  const sha=digest(readFileSync(file));
  assert.throws(()=>openHistory(root),/unrelated_history_database/);
  assert.equal(digest(readFileSync(file)),sha);
});

test('two slots rotate only private copies, with independent recovery and ownership checks',t=>{
  const root=dir(t),releases=join(root,'releases');
  fs.mkdirSync(releases);
  const file=i=>join(releases,'sea-v'+i+'.db');
  const select=i=>writeFileSync(join(root,'published.json'),JSON.stringify({version:i,file:'sea-v'+i+'.db'}));
  const original=randomBytes(9*1024**2);
  const h=openHistory(root);
  try{
    writeFileSync(file(1),original);
    select(1);
    h.capture('v1',file(1));
    h.adopt('v1',0);
    assert.throws(()=>h.reuse('v1'),/active_version/);
    const {output}=h.prepare('v1',1);
    const next=Buffer.from(original);
    next[42]^=1;
    writeFileSync(output,next);
    const staged=h.capture('v2',output,{managed:true,pending:2});
    assert.throws(()=>h.restore('v2',join(root,'pending.db')),/unknown_version/);
    assert.throws(()=>h.promote(0,'v2',staged.sha),/history_integrity_failed/);
    h.promote(1,'v2',staged.sha);
    h.seal('v2',staged.sha);
    select(2);
    assert.equal(h.reuse('v1'),0);
    const patch=h.prepare('v2',0);
    assert.equal(patch.written,65536);
    assert.equal(digest(readFileSync(patch.output)),digest(next));
    h.restore('v1',join(root,'old-copy'));
    assert.equal(digest(readFileSync(join(root,'old-copy'))),digest(original));
    fs.renameSync(patch.output,patch.output+'.saved');
    writeFileSync(patch.output,'other file');
    assert.throws(()=>h.prepare('v1',0),/history_path_mismatch/);
    assert.equal(readFileSync(patch.output,'utf8'),'other file');
  }finally{h.close();}
});

test('a rejected pre-commit check leaves no saved version',t=>{
  const root=dir(t),file=join(root,'db');
  writeFileSync(file,randomBytes(123456));
  const h=openHistory(root);
  try{
    assert.throws(()=>h.capture('v1',file,{validate:()=>{throw Error('cancelled');}}),/cancelled/);
    assert.equal(h.list().length,0);
    assert.ok(h.capture('v1',file).stored>0);
  }finally{h.close();}
});
