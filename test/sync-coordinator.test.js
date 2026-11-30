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

for(const newer of ['failed','abandoned','deleted'])test('earlier verified candidate after newer '+newer,async()=>{
  globalThis.indexedDB=indexedDB;
  const db=crypto.randomUUID(),a=new IndexedDbStore(db),b=new IndexedDbStore(db);
  const packet={packetVersion:1,revision:1,trip:{id:'t'},events:{},current:{},artifactManifest:[]};
  let start,finish;const pending=new Promise(r=>start=r);
  const old=await startLocalFirst({store:a,tripId:'t',render:async()=>{},api:{packet:()=>new Promise(r=>{finish=r;start();})}});
  await pending;
  if(newer==='failed'){
    const failed=await startLocalFirst({store:b,tripId:'t',render:async()=>{},api:{packet:async()=>{throw Error('offline');}}});
    assert.equal((await failed.sync).ok,false);
  }else await b.reserveSync('t');
  if(newer==='deleted')await b.removeTrip('t');
  finish(packet);assert.equal((await old.sync).ok,newer!=='deleted');
  assert.equal(Boolean(await b.getPacket('t')),newer!=='deleted');
});

test('all triggers respect a rate limit and one automatic retry resumes queued work',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let now=1000,calls=0;
  const c=new Coordinator(async()=>++calls===1?{ok:false,failure:{status:429,retryAfterSeconds:15}}:{ok:true},()=>true,()=>now);
  await c.request({},'manual');
  for(const trigger of ['manual','mutation','foreground','online','restore','recovered'])assert.equal(await c.request({},trigger),false);
  assert.equal(calls,1);now+=15000;t.mock.timers.tick(15000);await c.active.promise;
  assert.equal(calls,2);await c.request({},'foreground');assert.equal(calls,2);
  await c.request({},'manual');assert.equal(calls,3);
});
test('Retry-After accepts HTTP dates and integer seconds and bounds malformed input',async()=>{
  const {retryAfterSeconds}=await import('../client/sync-coordinator.js');
  const now=Date.UTC(2030,0,1);
  assert.equal(retryAfterSeconds(new Date(now+600000).toUTCString(),now),600);
  assert.equal(retryAfterSeconds('900',now),900);
  for(const value of [null,'','-1','2.5','n/a'])assert.equal(retryAfterSeconds(value,now),300);
});

test('transient backoff and rejected authentication have different wake conditions',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0;
  const results=[{category:'network'},{code:'authentication_failed'}];
  const c=new Coordinator(async()=>{const failure=results[calls++];return {ok:!failure,failure};});
  await c.request({},'manual');
  await c.request({},'foreground');assert.equal(calls,1);
  await c.request({},'manual');assert.equal(calls,2);
  for(const trigger of ['mutation','foreground','restore','online'])await c.request({},trigger);
  assert.equal(calls,2);await c.request({},'recovered');assert.equal(calls,3);
});

test('final 429 retains queued work until manual Sync starts a bounded sequence after the deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  globalThis.indexedDB=indexedDB;
  const db=new IndexedDbStore(crypto.randomUUID());
  const {replayQueue}=await import('../client/core.js');
  let now=0,release,accepted=false,writes=0;
  const calls=[];
  const limited={ok:false,failure:{status:429,retryAfterSeconds:60}};
  const c=new Coordinator(async(_scope,_trigger,_signal,ordinal)=>{
    calls.push(ordinal);
    if(calls.length===3)await new Promise(r=>release=r);
    if(!accepted)return limited;
    await replayQueue(db,{mutate:async()=>{writes++;}});return {ok:true};
  },()=>true,()=>now);
  const tick=ms=>{now+=ms;t.mock.timers.tick(ms);};
  await c.request({},'startup');
  tick(60000);await c.active.promise;
  tick(60000);await Promise.resolve();
  await db.enqueue({id:'durable',operation:'createKnowledge',arguments:{tripId:'t'}});
  const joined=c.request({},'mutation');release();await joined;
  for(const trigger of ['mutation','restore','online','foreground','recovered','mutation'])await c.request({},trigger);
  tick(600000);await Promise.resolve();
  assert.deepEqual(calls,[0,1,2]);assert.equal((await db.pending()).length,1);
  await c.request({},'manual');assert.deepEqual(calls,[0,1,2,0]);
  accepted=true;
  await c.request({},'explicit_retry');await c.request({},'mutation');
  tick(59999);assert.equal(calls.length,4);
  tick(1);await c.active.promise;
  assert.deepEqual(calls,[0,1,2,0,0]);assert.equal(writes,1);assert.equal((await db.pending()).length,0);
  assert.equal(c.last.ok,true);await c.request({},'foreground');assert.equal(calls.length,5);
});

test('a sleeping timer preserves its ordinal and switching scope cancels its successor',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let now=0,visible=true;const calls=[];
  const c=new Coordinator(async(s,_t,_signal,n)=>{calls.push([s.id,n]);return s.id==='b'?{ok:true}:{ok:false,failure:{category:'network'}};},()=>visible,()=>now);
  await c.request({id:'a'},'manual');visible=false;now+=5000;t.mock.timers.tick(5000);
  await c.request({id:'a'},'restore');assert.equal(calls.length,1);
  visible=true;await c.request({id:'a'},'online');await c.request({id:'b'},'selection');
  now+=30000;t.mock.timers.tick(30000);await Promise.resolve();
  assert.deepEqual(calls,[['a',0],['a',1],['b',0]]);
});

test('an edit joining mutation replay uses the next permitted pass immediately',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let finish;const calls=[];
  const c=new Coordinator(async(_scope,_trigger,_signal,ordinal)=>{
    calls.push(ordinal);
    if(ordinal===0){await new Promise(resolve=>finish=resolve);return {ok:false,failure:{category:'network'}};}
    return {ok:true};
  });
  const first=c.request({},'mutation');await Promise.resolve();
  assert.equal(c.request({},'mutation'),first);finish();await first;await c.active?.promise;
  t.mock.timers.tick(30000);assert.deepEqual(calls,[0,1]);assert.equal(c.last.ok,true);
});
