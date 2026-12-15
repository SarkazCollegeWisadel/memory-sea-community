import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {openHistory,hashFile} from './version-archive.mjs';
import {acquireSyncLock,verifySqlite} from './publication.mjs';

const usage='snapshot save NAME | list | verify NAME|all | restore NAME NEW_HOME';
const clean=name=>typeof name==='string' && /^[a-z0-9_-]{1,96}$/.test(name) && name!=='all';

function validate(file) {
  try {verifySqlite(file);}
  finally {
    // SQLite can create empty WAL sidecars beside a read-only, isolated output.
    for(const suffix of ['-wal','-shm']){
      try{fs.unlinkSync(file+suffix);}catch(e){if(e.code!=='ENOENT') throw e;}
    }
  }
}

export function snapshot(home,args) {
  const [action,name,dest]=args;
  const save=action==='save';
  const counts=new Map([['save',2],['list',1],['verify',2],['restore',3]]);
  if(counts.get(action)!==args.length || (action!=='list' && !clean(name) && !(action==='verify' && name==='all')))
    throw Error(usage);
  if(action==='list' && !fs.existsSync(path.join(home,'history.db'))) return [];
  const source=path.join(home,'memory.sqlite');
  if(save && !fs.existsSync(source)) throw Error('memory_not_found');
  const unlock=save?acquireSyncLock(home):null;
  let archive;
  try {
    archive=openHistory(home,{readOnly:!save});
    if(action==='list') return archive.list();
    if(save) {
      // The ordinary store must be closed. Never archive a main file behind a live WAL.
      const expected=hashFile(source);
      verifySqlite(source);
      const row=archive.capture(name,source,{validate:sha=>{if(sha!==expected) throw Error('source_changed');}});
      if(row.sha!==expected || archive.verify(name).sha!==expected) throw Error('history_integrity_failed');
      return row;
    }
    if(action==='verify'){
      if(name==='all') archive.integrity();
      const names=name==='all'?archive.list().map(r=>r.name):[name];
      return names.map(id=>{
        const temp=path.join(home,'verify-'+randomUUID()+'.tmp');
        const row=archive.restore(id,temp,validate);
        fs.unlinkSync(temp);
        return {name:id,bytes:row.bytes,sha:row.sha,sqlite:true};
      });
    }
    if(!archive.info(name)||archive.info(name).pending) throw Error('unknown_version');
    if(!dest || fs.existsSync(dest)) throw Error('choose_new_destination');
    const folder=path.resolve(dest);
    fs.mkdirSync(folder,{mode:0o700});
    try {
      const row=archive.restore(name,path.join(folder,'memory.sqlite'),validate);
      return {name,sha:row.sha,restored:true,sqlite:true};
    } catch(e) {
      try{fs.rmdirSync(folder);}catch{}
      throw e;
    }
  } finally {archive?.close();unlock?.();}
}
