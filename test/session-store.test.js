import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {SessionStore,SessionError,providerFailure} from '../server/session-store.mjs';

test('two workers share renewal after suspension, lost response and restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'porter-session-')),file=join(dir,'state.db'),key=randomBytes(32);
  const now=Date.now(), open=()=>new SessionStore(file,key,'owner',()=>now);
  const a=open(),b=open();t.after(async()=>{a.db.close();b.db.close();await rm(dir,{recursive:true,force:true});});
  const old={access:'old',refresh:'original',expires:now-8*3600000},handle=a.issue(old);
  let calls=0;
  const rotate=async token=>{assert.equal(token,old.refresh);calls++;await new Promise(r=>setTimeout(r,20));return {access:'next',refresh:'rotated',expires:now+3600000};};
  await Promise.all([a,b].map(worker=>worker.renew(handle,rotate,()=>{})));
  const restarted=open();try{await restarted.renew(handle,rotate,()=>{});assert.equal(restarted.read(handle).refresh,'rotated');}finally{restarted.db.close();}
  assert.equal(calls,1);
  const row=a.db.prepare('SELECT id,secret FROM sessions').get();
  assert.notEqual(row.id,handle);assert.ok(!Buffer.from(row.secret).includes(Buffer.from('rotated')));
});
test('temporary failures retain renewal state and logout fences late rotation',async()=>{
  let clock=Date.now();const store=new SessionStore(':memory:',randomBytes(32),'owner',()=>clock),handle=store.issue({refresh:'old',expires:0});
  try{
    for(const status of [429,503]){
      await assert.rejects(store.renew(handle,async()=>{throw providerFailure({status});},()=>{}),e=>e.status===status);
      await assert.rejects(store.renew(handle,()=>assert.fail('Backoff must precede provider I/O'),()=>{}),e=>e.status===status && e.retryAfter>0);
      clock+=300001;
    }
    let release;
    const renewal=store.renew(handle,()=>new Promise(resolve=>{release=resolve;}),()=>{});
    store.revoke(handle);release({access:'late',refresh:'late',expires:Date.now()+3600000});
    await assert.rejects(renewal,SessionError);assert.throws(()=>store.read(handle),e=>e.status===401);
  }finally{store.db.close();}
});
test('provider rejection revokes the handle and migration retries converge',async()=>{
  const store=new SessionStore(':memory:',randomBytes(32),'owner'),old={refresh:'legacy',expires:0};
  try{
    const handle=store.issue(old,'legacy');assert.equal(store.issue(old,'legacy'),handle);
    await assert.rejects(store.renew(handle,async()=>{throw providerFailure({code:'refresh_token_not_found'});},()=>{}),e=>e.status===401);
    assert.throws(()=>store.read(store.issue(old,'legacy')),e=>e.status===401);
  }finally{store.db.close();}
});
