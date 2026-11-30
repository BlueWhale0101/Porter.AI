export const policy={fresh:300000,retries:[5000,30000],packet:30000,artifact:45000};
export class Coordinator{
  constructor(execute,available=()=>true,now=()=>Date.now()){Object.assign(this,{execute,available,now});}
  invalidate(){this.active?.controller.abort();this.active=null;this.last=null;clearTimeout(this.timer);}
  request(scope,trigger,retry=0){
    const key=JSON.stringify([scope.id,scope.perspective??null,scope.view,scope.authGeneration]);
    if(this.active?.key===key){
      if(trigger==='mutation')this.active.dirty=true;
      return this.active.promise;
    }
    if(this.active)this.invalidate();
    if(['foreground','restore','online','recovered'].includes(trigger)){
      if(!this.available())return Promise.resolve(false);
      if(this.last?.key===key && trigger!=='recovered' && (this.last.blocked||this.now()<this.last.until))return Promise.resolve(this.last.ok);
    }
    clearTimeout(this.timer);
    const flight={key,controller:new AbortController()};
    this.active=flight;
    flight.promise=Promise.resolve().then(async()=>{
      if(this.active!==flight)return false;
      const {ok,failure}=await this.execute(scope,trigger,flight.controller.signal,retry);
      if(this.active!==flight)return false;
      const transient=failure?.category==='network'||failure?.status>=500||failure?.status===429||failure?.code==='auth_dependency';
      const delay=transient&&retry<policy.retries.length?Math.max(policy.retries[retry],failure.status===429?(failure.retryAfterSeconds??300)*1000:0):0;
      this.last={key,ok,blocked:failure?.code==='authentication_failed',until:this.now()+(ok?policy.fresh:delay)};
      if(delay&&this.available())this.timer=setTimeout(()=>{if(this.available())this.request(scope,'retry',retry+1);},delay);
      return ok;
    }).finally(()=>{
      if(this.active!==flight)return;
      this.active=null;
      if(flight.dirty&&this.available()&&!this.last?.blocked)this.request(scope,'mutation');
    });
    return flight.promise;
  }
}
