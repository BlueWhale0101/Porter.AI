import test from 'node:test';
import assert from 'node:assert/strict';
import {Coordinator,policy} from '../client/sync-coordinator.js';
import {IndexedDbStore,startLocalFirst,checksum} from '../client/core.js';
import {indexedDB} from 'fake-indexeddb';
test('equivalent intents join and restored pages respect the freshness window',async()=>{
  let now=0,calls=0,finish;
  const c=new Coordinator(()=>{calls++;return new Promise(r=>finish=r);},()=>true,()=>now);
  const first=c.request({},'startup');assert.equal(c.request({},'manual'),first);
  await Promise.resolve();finish({ok:true});await first;
  assert.equal(await c.request({},'restore'),true);assert.equal(calls,1);
  now+=policy.fresh;const next=c.request({},'foreground');await Promise.resolve();finish({ok:true});await next;assert.equal(calls,2);
});
test('separate connections reject a late candidate and reuse verified bytes',async()=>{
  globalThis.indexedDB=indexedDB;
  const db=crypto.randomUUID(),a=new IndexedDbStore(db),b=new IndexedDbStore(db);
  const data=new Uint8Array([1]),artifact={id:'pass',eventId:'e',offlineRequired:true,version:'v1',checksum:await checksum(data)};
  const packet={packetVersion:1,revision:2,trip:{id:'t'},events:{},current:{},artifactManifest:[artifact]};
  let start,finish,downloads=0;const gate=new Promise(r=>start=r);
  const run=(store,source)=>startLocalFirst({store,tripId:'t',render:async()=>{},api:{packet:source,artifact:async()=>{downloads++;return {data,version:'v1'};}}});
  const old=await run(a,()=>new Promise(r=>{finish=r;start();}));await gate;
  const newer=await run(b,async()=>packet);assert.equal((await newer.sync).ok,true);
  finish({...packet,revision:1});assert.equal((await old.sync).error.code,'superseded');
  const repeat=await run(a,async()=>packet);await repeat.sync;assert.equal(downloads,1);assert.equal(repeat.attempt.artifacts.reused,1);
});
