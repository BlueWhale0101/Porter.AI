import {createClient} from '@supabase/supabase-js';
import {SessionError,rejected,providerFailure} from './session-store.mjs';

const ACCESS='__Host-porter-access',REFRESH='__Host-porter-refresh',HANDLE='__Host-porter-session';
export function cookies(request){return Object.fromEntries((request.headers.cookie??'').split(';').map(x=>x.trim().split(/=(.*)/s)).filter(x=>x[0]));}
function writeCookies(res,handle){
  const common='; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=';
  res.setHeader('Set-Cookie',[`${HANDLE}=${handle??''}${common}${handle?2592000:0}`,ACCESS+'='+common+'0',REFRESH+'='+common+'0']);
}
function providerClient(config){
  const deadline=AbortSignal.timeout(10000);
  return createClient(config.runtime.PORTER_SUPABASE_URL,config.runtime.PORTER_SUPABASE_KEY,{
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{fetch:(url,opts)=>fetch(url,{...opts,signal:deadline})}
  });
}
export function installAuth(app,config,{store,newClient=()=>providerClient(config),migrationUntil=0}={}){
  let start=Date.now(),attempts=0;
  const limit=()=>{if(Date.now()-start>=300000){start=Date.now();attempts=0;}if(++attempts>30)throw new SessionError(429,'auth_rate_limited');};
  const unpack=result=>{
    if(result.error)throw providerFailure(result.error);
    if(result.data?.user && result.data.user.id!==config.ownerId)throw rejected();
    const session=result.data?.session;
    if(!result.data?.user||!session?.refresh_token||!session.access_token)throw new SessionError(503,'auth_dependency');
    return {access:session.access_token,refresh:session.refresh_token,expires:1000*(session.expires_at??(Date.now()/1000+(session.expires_in??3600)))};
  };
  app.use('/auth',(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
  app.post(['/auth/login','/auth/refresh','/auth/refresh-handle','/auth/logout'],async(req,res)=>{
    const jar=cookies(req);let handle=jar[HANDLE];
    res.locals.auth={hadHandle:Boolean(handle),hadLegacyRefresh:Boolean(jar[REFRESH])};
    try{
      if(req.path==='/auth/logout'){
        if(handle)store.revoke(handle);
        if(jar[REFRESH])store.revoke(store.issue({expires:0,refresh:jar[REFRESH]},jar[REFRESH]));
        writeCookies(res,null);
      }else if(req.path==='/auth/login'){
        limit();const {email,password}=req.body??{};
        if(typeof email!=='string'||typeof password!=='string'||email.length>320||password.length>4096)throw rejected();
        const session=unpack(await newClient().auth.signInWithPassword({email,password}));
        const next=store.issue(session);if(handle)store.revoke(handle);writeCookies(res,next);
      }else{
        const migrate=!handle;
        // A held browser lock may belong to a suspended cookie writer.
        // This endpoint may use an existing handle but must never set cookies.
        if(migrate && req.path==='/auth/refresh-handle')throw new SessionError(503,'auth_dependency');
        if(migrate){if(!jar[REFRESH] || !(Date.now()<migrationUntil))throw rejected();limit();handle=store.issue({expires:0,refresh:jar[REFRESH]},jar[REFRESH]);}
        await store.renew(handle,async refresh=>unpack(await newClient().auth.refreshSession({refresh_token:refresh})),state=>{res.locals.auth.coordination=state;});
        if(migrate)writeCookies(res,handle);
      }
      res.locals.auth.outcome=req.path==='/auth/logout'?'signed_out':'authenticated';res.json({ok:true});
    }catch(error){
      const failure=error instanceof SessionError?error:new SessionError(503,'auth_dependency');
      res.locals.auth.outcome=failure.code;if(failure.status===429||failure.retryAfter)res.set('Retry-After',String(failure.retryAfter??300));
      res.status(failure.status).json({code:failure.code});
    }
  });
  return (req,res)=>{
    const jar=cookies(req);
    if(!jar[HANDLE])return store?null:jar[ACCESS];
    const session=store.read(jar[HANDLE]);
    if(session.expires<=Date.now())return null;
    // Invalidate only the credential actually rejected by the protected API.
    res.once('finish',()=>{if(res.statusCode===401){try{store.expireAccess(jar[HANDLE],session.access);}catch{/* Next request revalidates. */}}});
    return session.access;
  };
}
