import {DatabaseSync} from 'node:sqlite';
import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

const lifetime=30*86400000;
export class SessionError extends Error {
  constructor(status,code){super(code);this.status=status;this.code=code;}
}
export const rejected=()=>new SessionError(401,'session_rejected');
export function providerFailure(error){
  if(error?.status===429)return new SessionError(429,'auth_rate_limited');
  if(['refresh_token_not_found','refresh_token_already_used','session_not_found','session_expired','user_banned','user_not_found','invalid_credentials'].includes(error?.code))return rejected();
  return new SessionError(503,'auth_dependency');
}

export class SessionStore {
  constructor(path,key,owner,clock=Date.now){
    if(key?.length!==32)throw Error('Session encryption requires a 32-byte key');
    this.key=key;this.owner=owner;this.clock=clock;
    this.db=new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, secret BLOB, until_ms INTEGER, lease TEXT, lease_end INTEGER DEFAULT 0, retry_at INTEGER DEFAULT 0, retry_status INTEGER DEFAULT 0);`);
  }
  id(handle){return createHash('sha256').update(handle).digest('hex');}
  seal(id,value){
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.key,iv);
    cipher.setAAD(Buffer.from(this.owner+id));
    const bytes=Buffer.concat([cipher.update(JSON.stringify(value)),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),bytes]);
  }
  open(id,blob){
    const cipher=createDecipheriv('aes-256-gcm',this.key,blob.subarray(0,12));
    cipher.setAAD(Buffer.from(this.owner+id));cipher.setAuthTag(blob.subarray(12,28));
    return JSON.parse(Buffer.concat([cipher.update(blob.subarray(28)),cipher.final()]));
  }
  issue(session,legacy){
    const handle=legacy?createHmac('sha256',this.key).update('migration:'+this.owner+':'+legacy).digest('base64url'):randomBytes(32).toString('base64url');
    const id=this.id(handle);
    this.db.prepare('DELETE FROM sessions WHERE until_ms<=?').run(this.clock());
    this.db.prepare('INSERT OR IGNORE INTO sessions(id,secret,until_ms) VALUES(?,?,?)').run(id,this.seal(id,session),this.clock()+lifetime);
    return handle;
  }
  read(handle){
    const id=this.id(handle),row=this.db.prepare('SELECT * FROM sessions WHERE id=? AND until_ms>?').get(id,this.clock());
    if(!row?.secret)throw rejected();
    return this.open(id,row.secret);
  }
  expireAccess(handle,access){
    const id=this.id(handle),row=this.db.prepare('SELECT secret FROM sessions WHERE id=?').get(id);
    if(!row?.secret)return;
    const current=this.open(id,row.secret);
    if(current.access===access)this.db.prepare('UPDATE sessions SET secret=? WHERE id=? AND secret=?').run(this.seal(id,{...current,expires:0}),id,row.secret);
  }
  revoke(handle){this.db.prepare('UPDATE sessions SET secret=NULL,lease=NULL WHERE id=?').run(this.id(handle));}
  async renew(handle,rotate,report){
    const id=this.id(handle),lease=randomUUID(),deadline=Date.now()+18000;
    while(Date.now()<deadline){
      const current=this.read(handle);
      if(current.expires>this.clock()+1000){report('current');return;}
      const retry=this.db.prepare('SELECT retry_at,retry_status FROM sessions WHERE id=?').get(id);
      if(retry?.retry_at>this.clock()){
        report('backoff');
        const error=new SessionError(retry.retry_status,retry.retry_status===429?'auth_rate_limited':'auth_dependency');
        error.retryAfter=Math.ceil((retry.retry_at-this.clock())/1000);throw error;
      }
      if(!this.db.prepare('UPDATE sessions SET lease=?,lease_end=? WHERE id=? AND secret IS NOT NULL AND (lease IS NULL OR lease_end<=?) AND retry_at<=?').run(lease,this.clock()+20000,id,this.clock(),this.clock()).changes){report('joined');await sleep(80);continue;}
      try{
        const latest=this.read(handle);
        if(latest.expires>this.clock()+1000)return;
        report('rotated');
        const next=await rotate(latest.refresh);
        if(!this.db.prepare('UPDATE sessions SET secret=? WHERE id=? AND lease=? AND secret IS NOT NULL').run(this.seal(id,next),id,lease).changes)throw new SessionError(503,'auth_superseded');
        return;
      }catch(error){
        if(error instanceof SessionError && error.status===401){
          if(!this.db.prepare('UPDATE sessions SET secret=NULL WHERE id=? AND lease=?').run(id,lease).changes)throw new SessionError(503,'auth_superseded');
        }else{
          const status=error?.status===429?429:503;
          this.db.prepare('UPDATE sessions SET retry_at=?,retry_status=? WHERE id=? AND lease=?').run(this.clock()+(status===429?300000:2000),status,id,lease);
        }
        throw error;
      }finally{this.db.prepare('UPDATE sessions SET lease=NULL WHERE id=? AND lease=?').run(id,lease);}
    }
    throw new SessionError(503,'auth_busy');
  }
}
