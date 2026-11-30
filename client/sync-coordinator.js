export const policy={fresh:300000,retries:[5000,30000],packet:30000,artifact:45000};
export function retryAfterSeconds(raw,now=Date.now()){
  const text=raw?.trim()??'';
  if(/^\d+$/.test(text)&&Number.isSafeInteger(Number(text)*1000+now))return Math.max(1,Number(text));
  if(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(text)){
    const date=Date.parse(text);if(Number.isFinite(date))return Math.max(1,Math.ceil((date-now)/1000));
  }
  return 300;
}
export class Coordinator{
  constructor(execute,available=()=>true,now=()=>Date.now()){
    Object.assign(this,{execute,available,now});
  }
  invalidate(){
    clearTimeout(this.timer);
    this.active?.controller.abort();
    this.active=null;this.sequence=null;this.last=null;
  }
  #schedule(sequence){
    clearTimeout(this.timer);
    if(this.sequence!==sequence||sequence.next>policy.retries.length||!this.available())return;
    const due=Math.max(sequence.due,this.rateUntil??0);
    this.timer=setTimeout(()=>{
      if(this.sequence!==sequence||!this.available())return;
      if(this.now()<due)this.#schedule(sequence);
      else this.request(sequence.scope,'retry');
    },Math.min(2147483647,Math.max(1,due-this.now())));
  }
  request(scope,trigger){
    const key=JSON.stringify([scope.id,scope.perspective??null,scope.view,scope.authGeneration]);
    if(this.active?.key===key){
      if(trigger==='mutation')this.active.dirty=true;
      return this.active.promise;
    }
    if(this.sequence&&this.sequence.key!==key)this.invalidate();
    const manual=['manual','explicit_retry'].includes(trigger);
    const passive=['foreground','restore','online','recovered'].includes(trigger);
    if(passive&&!this.available())return Promise.resolve(false);
    if(this.last?.blocked&&!manual&&!['signin','recovered'].includes(trigger))return Promise.resolve(false);
    if(this.last?.terminal&&passive&&trigger!=='recovered')return Promise.resolve(false);
    if(this.last?.ok&&passive&&this.now()<this.last.until)return Promise.resolve(true);
    let seq=this.sequence;
    if(!seq||manual||seq.done||trigger==='signin'||(this.last?.blocked&&trigger==='recovered')){
      seq=this.sequence={key,scope,next:0,due:0};
      this.last=null;
      clearTimeout(this.timer);
    }
    if(seq.next>policy.retries.length)return Promise.resolve(false);
    // Startup and selection still need local rendering. The persistent fetch
    // gate enforces the shared deadline before any protected network call.
    const localPaint=seq.next===0&&['startup','selection'].includes(trigger);
    const waitForBackoff=passive&&trigger!=='online'&&trigger!=='recovered';
    if(!localPaint&&(this.now()<(this.rateUntil??0)||(waitForBackoff&&this.now()<seq.due))){
      this.#schedule(seq);return Promise.resolve(false);
    }
    clearTimeout(this.timer);
    const retry=seq.next,flight={key,controller:new AbortController()};
    this.active=flight;
    flight.promise=Promise.resolve().then(async()=>{
      if(this.active!==flight)return false;
      const {ok,failure}=await this.execute(scope,trigger,flight.controller.signal,retry);
      if(this.active!==flight)return false;
      const now=this.now();
      const transient=failure?.category==='network'||failure?.status>=500||failure?.status===429||failure?.code==='auth_dependency';
      if(failure?.status===429)this.rateUntil=Math.max(this.rateUntil??0,now+1000*(failure.retryAfterSeconds??300));
      this.last={key,ok,terminal:!ok&&!transient,blocked:failure?.code==='authentication_failed',until:ok?now+policy.fresh:now};
      seq.done=!transient;
      if(transient){
        seq.next=retry+1;
        seq.due=now+(policy.retries[retry]??0);
        this.last.exhausted=seq.next>policy.retries.length;
        this.#schedule(seq);
      }
      return ok;
    }).finally(()=>{
      if(this.active!==flight)return;
      this.active=null;
      if(flight.dirty&&this.available()&&(this.last?.ok||(!seq.done&&!this.last?.exhausted)))this.request(scope,'mutation');
    });
    return flight.promise;
  }
}
