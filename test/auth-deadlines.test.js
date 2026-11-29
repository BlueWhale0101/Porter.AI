import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {authWrite} from '../client/session.js';

test('a queued cookie writer times out without sending',async()=>{
  let sent=false;
  const locks={request:(_name,{signal})=>delay(1000,null,{signal}).catch(()=>{throw signal.reason;})};
  await assert.rejects(authWrite(()=>{sent=true;},{locks,lockMs:5}),{name:'TimeoutError'});
  assert.equal(sent,false);
});

test('a stalled authentication fetch has a separate deadline after acquiring the lock',async()=>{
  let released=false;
  const locks={request:async(_name,_options,run)=>{try{return await run();}finally{released=true;}}};
  await assert.rejects(authWrite(signal=>delay(1000,null,{signal}).catch(()=>{throw signal.reason;}),{locks,networkMs:5}),{name:'TimeoutError'});
  assert.equal(released,true);
});

test('a suspended cookie writer permits only the explicitly read-only fallback',async()=>{
  const locks={request:(_name,{signal})=>delay(1000,null,{signal}).catch(()=>{throw signal.reason;})};
  const result=await authWrite(()=>assert.fail('cookie writer started'),{
    locks,lockMs:5,onLockTimeout:signal=>signal.aborted?'expired':'handle-only',
  });
  assert.equal(result,'handle-only');
});
