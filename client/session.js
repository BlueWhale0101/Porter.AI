import {retryAfterSeconds} from './sync-coordinator.js';
import { responseCorrelation, SyncFailure, transportFailure } from './sync-failure.js';

// The browser lock orders cookie-setting login, legacy exchange and logout
// inside a shared jar. SQLite coordinates independent jars and processes.
export async function authWrite(send, {locks=globalThis.navigator?.locks, lockMs=5000, networkMs=20000, onLockTimeout}={}) {
  const run=()=>send(AbortSignal.timeout(networkMs));
  if(!locks)return run();
  const deadline=Date.now()+lockMs;
  const signal=AbortSignal.timeout(lockMs);
  let acquired=false;
  try{
    return await locks.request('porter-auth-cookie',{signal},()=>{
      // A suspended waiter may resume before its active-time timer fires.
      if(Date.now()>=deadline)throw new DOMException('Authentication coordination timed out','TimeoutError');
      acquired=true;
      return run();
    });
  }catch(error){
    if(!acquired && error.name==='TimeoutError' && onLockTimeout)
      return onLockTimeout(AbortSignal.timeout(networkMs));
    throw error;
  }
}

// A packet deadline stops this caller waiting without aborting a shared renewal.
async function waitForRenewal(renewal,signal) {
  if(!signal)return renewal;
  let abort;
  try{
    return await Promise.race([renewal,new Promise((_,reject)=>{
      abort=()=>reject(signal.reason);
      if(signal.aborted)abort();
      else signal.addEventListener('abort',abort,{once:true});
    })]);
  }finally{signal.removeEventListener('abort',abort);}
}

// Network-only boundary. Constructing this client performs no I/O or authentication.
export function sessionFetch({fetcher=fetch,onAuthenticationRequired=()=>{},onAuthentication=()=>{}}={}) {
  let refresh, cooldown=0, epoch=0;
  async function request(url,options={},observation) {
    const generation=epoch;
    const check=()=>{if(generation!==epoch)throw new SyncFailure('session_renewal','cancelled','superseded');};
    const {phase,attempt}=observation??{};
    const send=async()=>{
      try{
        const response=await fetcher(url,{...options,credentials:'same-origin'});
        check();
        if(attempt)attempt.requests[phase]=responseCorrelation(response);
        return response;
      }catch(error){
        throw observation?transportFailure(phase,error,options.signal):error;
      }
    };
    let response=await send();
    if(response.status!==401)return response;
    const headers=attempt?{'X-Porter-Sync-Attempt':attempt.id}:{};
    if(Date.now()<cooldown)throw new SyncFailure('session_renewal','authentication','auth_rate_limited',{status:429});
    const joined=Boolean(refresh);
    const renewalId=refresh?.id??crypto.randomUUID();
    headers['X-Porter-Renewal']=renewalId;
    onAuthentication({operation:'renewal',state:'renewing',renewalId,joined,trigger:phase??'request'});
    const renew=(path,signal)=>{
      check();
      return fetcher(path,{method:'POST',credentials:'same-origin',headers,signal});
    };
    refresh??=authWrite(signal=>renew('/auth/refresh',signal),{
      onLockTimeout:signal=>renew('/auth/refresh-handle',signal),
    }).finally(()=>{if(generation===epoch)refresh=null;});
    refresh.id=renewalId;
    let renewal;
    try{renewal=await waitForRenewal(refresh,options.signal);}
    catch(error){
      check();
      if(!options.signal?.aborted)onAuthentication({operation:'renewal',state:'failed',outcome:error?.name==='TimeoutError'?'timeout':'network_error',renewalId,joined,status:null,requestId:null});
      if(observation){
        if(options.signal?.reason?.code==='timeout')throw new SyncFailure('session_renewal','network','timeout');
        throw transportFailure('session_renewal',error,options.signal);
      }
      throw error;
    }
    check();
    const correlation=responseCorrelation(renewal);
    const definitive=renewal.status===401 && (await renewal.clone().json().catch(()=>null))?.code==='session_rejected';
    check();
    const code=definitive?'authentication_failed':renewal.status===429?'auth_rate_limited':'auth_dependency';
    if(renewal.status===429)cooldown=Date.now()+1000*retryAfterSeconds(renewal.headers.get('Retry-After'));
    onAuthentication({operation:'renewal',state:renewal.ok?'succeeded':'failed',outcome:renewal.ok?'authenticated':code,renewalId,joined,retryAfterSeconds:renewal.status===429?Math.ceil((cooldown-Date.now())/1000):null,...correlation});
    if(attempt)attempt.requests.session_renewal=correlation;
    if(renewal.ok)response=await send();
    if(definitive)onAuthenticationRequired();
    if(observation&&!renewal.ok){
      throw new SyncFailure('session_renewal','authentication',code,correlation);
    }
    if(!renewal.ok && renewal.status===401 && !definitive)return new Response(null,{status:503,headers:{'X-Porter-Auth-Outcome':'auth_dependency'}});
    return renewal.ok?response:renewal;
  }
  request.reset=()=>{epoch++;cooldown=0;refresh=null;};
  return request;
}
export function installSignIn({button,interactions,onClose,onSignedIn,onPostLoginFailure=()=>{},onAuthentication=()=>{},onDisconnected=()=>{}}) {
  const dialog=document.createElement('dialog');dialog.id='sign-in-dialog';document.body.append(dialog);
  button.onclick=()=>{
    if(interactions.active)return;
    const owner=interactions.begin('sign-in');
    dialog.innerHTML='<button data-close>Close</button><h2>Porter sign in</h2><p>Sign in to synchronize. Saved Trips and tickets remain available on this device.</p><form><label>Email<input name="email" type="email" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button type="submit">Sign in</button></form><button data-logout>Disconnect sync</button><p role="status"></p>';
    dialog.querySelector('[data-close]').onclick=()=>dialog.close();
    dialog.addEventListener('close',()=>onClose(owner),{once:true});dialog.showModal();
    dialog.querySelector('form').onsubmit=async event=>{
      event.preventDefault();const form=event.currentTarget,submit=form.querySelector('button');submit.disabled=true;let accepted=false;
      try{const response=await authWrite(signal=>fetch('/auth/login',{signal,method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:form.elements.email.value.trim(),password:form.elements.password.value})}));
        form.elements.password.value='';
        onAuthentication({operation:'login',state:response.ok?'succeeded':'failed',...responseCorrelation(response)});
        if(!response.ok)throw new Error(response.status===429?'Please wait a few minutes and try again.':response.status===401?'Sign in failed. Check your Porter account and password.':'Sign-in service unavailable. Try again.');
        accepted=true;button.textContent='Account';const handoff=onSignedIn(async()=>{dialog.close();await onClose(owner);});await handoff;
      }catch(error){if(accepted)onPostLoginFailure();else dialog.querySelector('[role=status]').textContent=error.message;}finally{submit.disabled=false;}
    };
    dialog.querySelector('[data-logout]').onclick=async()=>{
      try{const response=await authWrite(signal=>fetch('/auth/logout',{signal,method:'POST',credentials:'same-origin'}));if(!response.ok)throw new Error();onAuthentication({operation:'logout',state:'signed_out',...responseCorrelation(response)});await onDisconnected();button.textContent='Sign in';dialog.querySelector('[role=status]').textContent='Sync disconnected. Local travel data is still saved on this device.';}catch{dialog.querySelector('[role=status]').textContent='Connect to the internet to disconnect this session.';}
    };
  };
}
