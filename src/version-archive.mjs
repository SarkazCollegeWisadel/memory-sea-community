import fs from 'node:fs';
import path from 'node:path';
import { createHash, hash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync, zstdDecompressSync, constants } from 'node:zlib';
import { checkedReleaseDirectory, publishedPath } from './publication.mjs';

// Each snapshot points to hash-addressed 8 MiB groups of 64 KiB blocks.
// A small edit normally adds one data block and one index group per touched region.
export const blockSize=65536;
const groupSize=128, digestSize=32;
const checksum=b=>hash('sha256',b,'buffer');
const check=ok=>{if (!ok) throw Error('history_integrity_failed');};
const options={params:{[constants.ZSTD_c_compressionLevel]:3}};
function stable(file) {
  const st=fs.lstatSync(file,{bigint:true});
  if (!st.isFile() || st.isSymbolicLink()) throw Error('history_path_mismatch');
  for (const suffix of ['-wal','-journal']) {
    try {
      const aux=fs.lstatSync(file+suffix);
      if(!aux.isFile()||aux.size) throw Error('active_sidecar');
    } catch (e) {if(e.code!=='ENOENT') throw e;}
  }
  return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':');
}

function identity(file) {
  const st=fs.lstatSync(file,{bigint:true});
  if(!st.isFile() || st.nlink!==1n || st.ino===0n) throw Error('history_path_mismatch');
  return st.dev+':'+st.ino;
}
function vacant(file) {
  for (const suffix of ['','-journal','-wal','-shm']) {
    try {fs.lstatSync(file+suffix);throw Error('history_path_mismatch');}
    catch(e) {if(e.code!=='ENOENT') throw e;}
  }
}

function read(fd,buf,at) {
  let offset=0;
  while(offset<buf.length) {
    const n=fs.readSync(fd,buf,offset,buf.length-offset,at+offset);
    check(n>0); offset+=n;
  }
}
function write(fd,buf,at) {
  let offset=0;
  while(offset<buf.length) {
    const n=fs.writeSync(fd,buf,offset,buf.length-offset,at+offset);
    check(n>0); offset+=n;
  }
}
export function hashFile(file) {
  const state=stable(file), fd=fs.openSync(file,'r');
  const sha=createHash('sha256'),block=Buffer.allocUnsafe(1024**2);
  try {
    let size;
    while((size=fs.readSync(fd,block,0,block.length,null))) sha.update(block.subarray(0,size));
    check(stable(file)===state);
    return sha.digest('hex');
  } finally {fs.closeSync(fd);}
}

export function openHistory(root,{readOnly=false,ledgerHistory}={}) {
  const file=path.join(root,'history.db');
  if(fs.existsSync(file)) identity(file);
  else {
    if(readOnly) throw Error('history_not_found');
    vacant(file);
    fs.closeSync(fs.openSync(file,'wx',0o600));
  }
  for(const suffix of ['-wal','-shm','-journal']) if(fs.existsSync(file+suffix)) identity(file+suffix);
  const db=new DatabaseSync(file,{readOnly});
  try {return bind(db,root,file,readOnly,ledgerHistory);}
  catch(e) {db.close();throw e;}
}

function bind(db,root,file,readOnly,ledgerHistory) {
  db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-32768;');
  const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name);
  if(names.length && (!names.includes('snapshots') || !names.includes('objects'))) throw Error('unrelated_history_database');
  if(!readOnly) db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS buffers(slot INTEGER PRIMARY KEY CHECK(slot IN (0,1)),fid TEXT UNIQUE NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS objects(
      hash BLOB UNIQUE NOT NULL, raw INTEGER NOT NULL, content BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS snapshots(
      name TEXT PRIMARY KEY, bytes INTEGER NOT NULL, sha TEXT NOT NULL, roots BLOB NOT NULL,
      stored INTEGER NOT NULL, created TEXT NOT NULL, managed INTEGER NOT NULL, pending INTEGER NOT NULL
    ) STRICT;`);
  const ledger=ledgerHistory?.(db,readOnly);
  const has=db.prepare('SELECT raw FROM objects WHERE hash=?');
  const insert=readOnly?null:db.prepare('INSERT INTO objects(hash,raw,content) VALUES(?,?,?)');
  const lookup=db.prepare('SELECT * FROM snapshots WHERE name=?');
  const fetch=db.prepare('SELECT raw,content FROM objects WHERE hash=?');
  const expose=({roots,...rest})=>rest;
  // These shortcuts live only for the duration of the current locked operation.
  // A new process, including crash recovery, must rehash the entire work file.
  const previous=new Map();
  let staged;
  function work(slot) {
    if(readOnly||![0,1].includes(slot)) throw Error('invalid_history_request');
    return path.join(root,'history-work-'+slot+'.db');
  }
  function slots() {
    if(readOnly) throw Error('invalid_history_request');
    return db.prepare('SELECT * FROM buffers ORDER BY slot').all();
  }
  function assertOwned(slot,file) {
    if(!slots().some(r=>r.slot===slot && r.fid===identity(file))) throw Error('history_path_mismatch');
  }
  function decode(key,expected) {
    const item=fetch.get(key);
    check(item && item.raw===expected && expected>0 && expected<=blockSize && item.content.length<=blockSize+512);
    let raw;
    try {raw=zstdDecompressSync(item.content,{maxOutputLength:expected});}
    catch {throw Error('history_integrity_failed');}
    check(raw.length===expected && checksum(raw).equals(key));
    return raw;
  }
  function capture(name,source,{managed=false,pending=false,created=new Date().toISOString(),validate}={}) {
    if(readOnly || !/^[a-z0-9_-]{1,96}$/.test(name)) throw Error('invalid_history_request');
    const state=stable(source), prior=lookup.get(name);
    if(prior) {
      if(prior.sha!==hashFile(source)||prior.pending) throw Error('version_collision');
      return expose(prior);
    }
    const bytes=fs.statSync(source).size;
    check(Number.isSafeInteger(bytes)&&bytes>0);
    let stored=0;
    function save(buf) {
      const key=checksum(buf), row=has.get(key);
      if(row) check(row.raw===buf.length);
      else {
        const data=zstdCompressSync(buf,options);
        check(zstdDecompressSync(data,{maxOutputLength:buf.length}).equals(buf));
        insert.run(key,buf.length,data);
        stored+=data.length;
      }
      return key;
    }
    const fd=fs.openSync(source,'r'), buffer=Buffer.allocUnsafe(blockSize), groups=[], parts=[], digest=createHash('sha256');
    try {
      db.exec('BEGIN IMMEDIATE');
      for(let pos=0;pos<bytes;pos+=blockSize) {
        const block=buffer.subarray(0,Math.min(blockSize,bytes-pos));
        read(fd,block,pos);
        digest.update(block);
        parts.push(save(block));
        if(parts.length===groupSize||pos+block.length===bytes) {
          groups.push(save(Buffer.concat(parts))); parts.length=0;
        }
      }
      check(stable(source)===state);
      const sha=digest.digest('hex'), roots=Buffer.concat(groups);
      db.prepare('INSERT INTO snapshots VALUES(?,?,?,?,?,?,?,?)')
        .run(name,bytes,sha,roots,stored,created,Number(managed),Number(pending));
      validate?.(sha);
      db.exec('COMMIT');
      if(pending) staged={name,source,state,sha};
      return {name,bytes,sha,stored,created,managed:Number(managed),pending:Number(pending)};
    } catch(e) {if(db.isTransaction) db.exec('ROLLBACK');throw e;}
    finally {fs.closeSync(fd);}
  }
  function visit(name,{output,reuse=false}={}) {
    const item=lookup.get(name);
    if(!item||item.pending) throw Error('unknown_version');
    const {sha,bytes}=item;
    const roots=Buffer.from(item.roots), count=Math.ceil(bytes/blockSize);
    check(Number.isSafeInteger(bytes)&&bytes>0 && roots.length===digestSize*Math.ceil(count/groupSize));
    let fd,created=false,written=0;
    const prior=reuse && previous.get(output);
    previous.delete(output);
    const digest=prior?null:createHash('sha256');
    try {
      if(output) {
        fd=fs.openSync(output,reuse?'r+':'wx',0o600);
        created=!reuse;
      }
      const oldSize=reuse?fs.fstatSync(fd).size:0;
      const buffer=Buffer.allocUnsafe(blockSize);
      for(let k=0;k<count;k+=groupSize) {
        const start=k/groupSize*digestSize;
        const n=Math.min(groupSize,count-k);
        if(prior && roots.subarray(start,start+digestSize).equals(prior.roots.subarray(start,start+digestSize))) continue;
        const group=decode(roots.subarray(start,start+digestSize),n*digestSize);
        for(let j=0;j<n;j++) {
          const key=group.subarray(j*digestSize,(j+1)*digestSize);
          const offset=(k+j)*blockSize, length=Math.min(blockSize,bytes-offset);
          if(oldSize>=offset+length) {
            const existing=buffer.subarray(0,length);
            read(fd,existing,offset);
            if(checksum(existing).equals(key)) {digest?.update(existing);continue;}
          }
          const raw=decode(key,length);
          digest?.update(raw);
          if(fd!==undefined) {write(fd,raw,offset);written+=length;}
        }
      }
      if(digest) check(digest.digest('hex')===sha);
      if(fd!==undefined) {
        if(oldSize>bytes) fs.ftruncateSync(fd,bytes);
        fs.fsyncSync(fd);
        fs.closeSync(fd);fd=undefined;
        if(!reuse || prior) check(hashFile(output)===sha);
      }
      return {...expose(item),written};
    } catch(e) {
      if(fd!==undefined) fs.closeSync(fd);
      if(created) fs.unlinkSync(output);
      throw e;
    }
  }
  return {
    file, close:()=>db.close(), capture, work, slots, ledger,
    integrity(){check(db.prepare('PRAGMA integrity_check').all().every(r=>r.integrity_check==='ok'));return true;},
    info(name) {const row=lookup.get(name);return row && expose(row);},
    list:()=>db.prepare('SELECT name,bytes,sha,stored,created,managed FROM snapshots WHERE pending=0 ORDER BY rowid').all(),
    restore(name,output,validate) {
      const dest=path.resolve(output);
      if(fs.existsSync(dest)) throw Error('destination_exists');
      for (const suffix of ['-journal','-wal','-shm']) if(fs.existsSync(dest+suffix)) throw Error('active_sidecar');
      const temp=path.join(path.dirname(dest),'restore-'+randomUUID()+'.tmp');
      const result=visit(name,{output:temp});
      // An exclusive link publishes complete bytes without overwriting anything.
      try {validate?.(temp); fs.linkSync(temp,dest);} finally {fs.unlinkSync(temp);}
      return result;
    },
    verify:name=>visit(name),
    // The only files eligible for incremental overwrite are internal work buffers.
    prepare(name,slot) {
      const output=work(slot);
      const reuse=fs.existsSync(output);
      if(reuse) {
        assertOwned(slot,output);
        for(const suffix of ['-journal','-wal','-shm']) if(fs.existsSync(output+suffix)) identity(output+suffix);
        // SQLite will roll back an interrupted transaction on a registered work file.
        if(fs.existsSync(output+'-journal')) {
          const rollback=new DatabaseSync(output);
          try {rollback.prepare('SELECT count(*) FROM sqlite_master').get();}
          finally {rollback.close();}
        }
        stable(output);
      } else {
        vacant(output);
        if(slots().some(r=>r.slot===slot)) throw Error('work_buffer_busy');
      }
      const result=visit(name,{output,reuse});
      if(!reuse) db.prepare('INSERT INTO buffers VALUES(?,?)').run(slot,identity(output));
      return {...result,output,slot};
    },
    adopt(name,slot) {
      if(!/^v[1-9]\d*$/.test(name)) throw Error('invalid_history_request');
      const source=path.join(checkedReleaseDirectory(root),'sea-'+name+'.db');
      vacant(work(slot));
      check(hashFile(source)===visit(name).sha);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT INTO buffers VALUES(?,?)').run(slot,identity(source));
        db.prepare('UPDATE snapshots SET managed=1 WHERE name=?').run(name);
        db.exec('COMMIT');
      } catch(e) {db.exec('ROLLBACK');throw e;}
    },
    reuse(name) {
      const item=lookup.get(name);
      if(!/^v[1-9]\d*$/.test(name) || !item?.managed || item.pending) throw Error('history_path_mismatch');
      const source=path.join(checkedReleaseDirectory(root),'sea-'+name+'.db');
      if(source===publishedPath(root,null)) throw Error('active_version');
      const slot=slots().find(r=>r.fid===identity(source))?.slot;
      const target=work(slot);
      vacant(target);
      // Never consume the last known-good copy of a generation.
      check(hashFile(source)===visit(name).sha);
      assertOwned(slot,source);
      fs.renameSync(source,target);
      previous.set(target,item);
      return slot;
    },
    promote(slot,name,sha) {
      const item=lookup.get(name);
      check(/^v[1-9]\d*$/.test(name) && item?.managed && item.pending===slot+1 && item.sha===sha);
      const output=work(slot);
      assertOwned(slot,output);
      const dest=path.join(checkedReleaseDirectory(root),'sea-'+name+'.db');
      vacant(dest);
      if(staged?.name===name && staged.source===output) check(staged.sha===sha && stable(output)===staged.state);
      else check(hashFile(output)===sha);
      fs.renameSync(output,dest);
    },
    seal(name,sha,state) {
      const item=lookup.get(name);
      check(item && item.sha===sha);
      db.exec('BEGIN IMMEDIATE');
      try {
        if(state) ledger.record(name,state);
        if(item.pending) db.prepare('UPDATE snapshots SET pending=0 WHERE name=? AND sha=?').run(name,sha);
        db.exec('COMMIT');
      }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}
    }
  };
}
