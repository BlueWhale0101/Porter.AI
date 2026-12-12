import {Coordinator,retryAfterSeconds} from './sync-coordinator.js';
import { retireParkingReceipts } from './journey-receipts.js';
import { correlationId, responseCorrelation, SyncFailure, transportFailure } from './sync-failure.js';
import { withoutDeletedEvents } from './deleted-events.js';
import { createKnowledgeUI } from './knowledge-ui.js';
import { openConflictRecovery } from './conflict-ui.js';
import { mutationFailure } from './conflicts.js';
import { installEventDeletion } from './event-deletion.js';
import { installTripDeletion } from './trip-deletion.js';
import { recordEvent,undoEvent,retireEventReceipts } from './event-mutations.js';
import { EVENT_VISUAL_ROLES,eventVisualLabel,eventVisualRole } from '../src/event-visual.js';
import { installExplicitSave, installTimezonePicker } from './event-editor.js';
import { validateTemporal } from '../src/temporal.js';
import { calendarMarkup as renderCalendar, dayHeading, EVENT_COLORS } from './calendar.js';
import { parkingCaptureId } from '../src/parking.js';
import { installUpdates } from './updates.js';
import QRCode from 'qrcode';
import { sessionFetch, installSignIn } from './session.js';
import { diagnosticsSnapshot, installDiagnostics, workerIdentity } from './diagnostics.js';
import JsBarcode from 'jsbarcode';
import { IndexedDbStore, PerformanceTrace, createSyncAttempt, replayQueue, startLocalFirst } from './core.js';
import { InteractionController, releaseAndAdoptIfSafe } from './interaction.js';
import { activeJourney, doorEntries, eventTime, journeyTime, localTime, mapUrl, navigationFor, requestLocation, ticketSummary } from './journey.js';
import { itineraryProjection, localDateTimeValue, planningDetails, tripPlanningSummary, prepareJourney, localJourney, zonedDateTimeToIso } from './planning.js';
import { hasUsableLocalPacket, newParticipantId, normalizeParticipants, participantRemovalAllowed } from './library.js';

import { artwork, artMarkup, eventIconMarkup, resolveArtwork, systemMarkup, installArtFallback } from './artwork.js';
const fixtureMode=import.meta.env.DEV && new URLSearchParams(location.search).has('porter-fixture');
const fixtureState=new URLSearchParams(location.search).get('porter-fixture')||'ready';
const fixture=fixtureMode?await (await import('./dev/fixtures.js')).createFixtures(fixtureState):null;
const store=fixture?.store??new IndexedDbStore(), root=document.querySelector('#app'), status=document.querySelector('#status'), interactions=new InteractionController();
let activeRun, packet, viewPacket, trace, deferredPacket=null, door={eventId:null,index:0}, surface='journey', perspectiveParticipantId=null;
let calendarMode='week',calendarWeek=null,calendarTrip=null;
let latestAttempt=null,lastAuthentication=null,lastRequestError=null,swError=null,updates=null,lastEventSaveMs=null;
let authGeneration=0,pendingIdentity=null;
let handoff=null,handoffHistory=[],authHistory=[];
function transitionAuthentication(){
  if(handoff){
    const entry={intentId:handoffHistory.at(-1).intentId,stage:'superseded'};
    handoffHistory=[...handoffHistory.slice(-7),entry];
    lastAuthentication={...lastAuthentication,handoff:entry,handoffHistory};
  }
  pendingIdentity=null;coordinator.invalidate();
  authGeneration++;
  handoff=null;
  request.reset();
  launchGeneration++;
  libraryGeneration++;
  deferredPacket=null;
  deferredHydration=null;
}
const noteAuthentication=result=>{
  if((result.operation==='login' && result.state==='succeeded')||result.operation==='logout'){transitionAuthentication();sessionChannel?.postMessage(result.operation);}
  const entry={...result,at:new Date().toISOString()};
  authHistory=[...authHistory.slice(-15),entry];
  lastAuthentication={...entry,history:authHistory,handoff:handoffHistory.at(-1)??null};
  if(result.operation==='renewal' && result.state==='succeeded'){document.querySelector('#account').textContent='Account';if(coordinator.last&&!coordinator.last.ok&&!coordinator.active)signalSync('recovered');}
};
async function signInSync(release){
  if(handoff)return handoff;
  const generation=authGeneration;
  const current=()=>generation===authGeneration;
  const intentId=crypto.randomUUID();
  const mark=stage=>{const entry={intentId,stage};handoffHistory=[...handoffHistory.slice(-7),entry];lastAuthentication={...lastAuthentication,handoff:entry,handoffHistory};};
  mark('credentials_accepted');
  handoff=Promise.resolve().then(async()=>{
    await release();if(!current())return;
    pendingIdentity={intentId,mark,current,verified:false};
    const ok=await launch(undefined,undefined,true,intentId,'signin');
    if(current())mark(ok?'sync_completed':coordinator.rateUntil>Date.now()?'sync_deferred':'sync_failed');
  }).catch(error=>{if(!current())return;mark(handoffHistory.at(-1)?.stage==='credentials_accepted'?'identity_failed':'sync_failed');throw error;}).finally(()=>{if(current())handoff=null;});
  return handoff;
}
const request=sessionFetch({
  fetcher:async(url,options)=>{
    const now=Date.now();
    const until=Math.max(coordinator.rateUntil??0,await store.rateDeadline?.()??0);
    if(until>now){
      coordinator.rateUntil=until;
      return new Response(null,{status:429,headers:{'Retry-After':String(Math.ceil((until-now)/1000))}});
    }
    const response=await fetch(url,options);
    if(response.status===429){
      const deadline=Date.now()+1000*retryAfterSeconds(response.headers.get('Retry-After'));
      coordinator.rateUntil=Math.max(coordinator.rateUntil??0,deadline);
      await store.updateSetting?.('syncRateLimit',previous=>Math.max(previous??0,deadline));
    }
    return response;
  },
  onAuthentication:noteAuthentication,
  onAuthenticationRequired:()=>{document.querySelector('#account').textContent='Sign in';},
});
const sessionChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('porter-auth-change'):null;
sessionChannel?.addEventListener('message',async event=>{
  if(!['login','logout'].includes(event.data))return;
  transitionAuthentication();
  const generation=authGeneration;
  await knowledgeUI.disconnected();
  if(generation!==authGeneration)return;
  document.querySelector('#account').textContent=event.data==='logout'?'Sign in':'Account';
});
const headers=()=>({});
const fail=async response=>{if(response.ok)return response;const body=await response.json().catch(()=>({}));lastRequestError={status:response.status,code:response.status===401?'authentication_failed':response.status===404?'not_found':'request_failed',requestId:correlationId(response.headers.get('X-Request-ID'))};const error=new Error(response.status===401?'Sign in to synchronize; your saved data is still available.':body.message??'Porter request failed');error.code=response.status===409?'revision_conflict':response.status===401?'authentication_failed':response.status===400?'invalid_semantic_input':response.status===404?'not_found':'backend_error';throw error;};
async function syncResponse(url,phase,{signal,attempt}={}){
  const headers=attempt?{'X-Porter-Sync-Attempt':attempt.id}:{};
  const response=await request(url,{signal,headers},{phase,attempt});
  if(response.ok)return response;
  const correlation=responseCorrelation(response);
  if(response.status===429){
    const error=new SyncFailure(phase,'network','rate_limited',correlation);
    const raw=response.headers.get('Retry-After');
    error.retryAfterSeconds=retryAfterSeconds(raw);
    throw error;
  }
  if(response.headers.has('X-Porter-Auth-Outcome'))throw new SyncFailure(phase,'authentication',response.status===429?'auth_rate_limited':'auth_dependency',correlation);
  if(response.status===401)throw new SyncFailure(phase,'authentication','auth_dependency',correlation);
  if(phase==='identity_verification')throw new SyncFailure(phase,'authentication','auth_dependency',correlation);
  const isTrip=phase==='trip_retrieval';
  throw new SyncFailure(phase,isTrip?'trip':'artifact',isTrip?'trip_unavailable':'artifact_unavailable',correlation);
}

const productionApi={eventDeletionPreview:async id=>(await fail(await request(`/client/events/${id}/deletion`,{signal:AbortSignal.timeout(30000)}))).json(),deleteEvent:async(id,expected)=>(await fail(await request(`/client/events/${id}`,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({expected}),signal:AbortSignal.timeout(30000)}))).json(),deletionPreview:async id=>(await fail(await request(`/client/trips/${id}/deletion`,{signal:AbortSignal.timeout(30000)}))).json(),deleteTrip:async(id,expected)=>(await fail(await request(`/client/trips/${id}`,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({expected}),signal:AbortSignal.timeout(30000)}))).json(),trips:async()=>(await fail(await request('/client/trips',{headers:headers()}))).json(),packet:async(id,perspective=null,options)=>{
  const phase='trip_retrieval';
  const response=await syncResponse(`/client/trips/${id}/packet${perspective ? `?perspective=${encodeURIComponent(perspective)}` : ''}`,phase,options);
  try{return await response.json();}
  catch(error){
    if(error instanceof SyntaxError)throw new SyncFailure(phase,'trip','invalid_packet',responseCorrelation(response));
    throw transportFailure(phase,error,options?.signal);
  }
},artifact:async(artifact,options)=>{
  const phase='artifact_retrieval';
  const response=await syncResponse(`/client/artifacts/${artifact.eventId}/${artifact.id}`,phase,options);
  try{return {data:await response.arrayBuffer(),version:response.headers.get('X-Porter-Artifact-Version')||undefined};}
  catch(error){throw transportFailure(phase,error,options?.signal);}
},mutate:async mutation=>(await fail(await request('/client/mutate',{method:'POST',headers:{...headers(),'Content-Type':'application/json'},body:JSON.stringify(mutation),signal:AbortSignal.timeout(30000)}))).json()};
const api=fixture?.api??productionApi;
const knowledgeUI=createKnowledgeUI({root,status,store,request,fail,interactions,getTrip:()=>packet?.trip,getPacket:()=>packet,onNavigate:()=>{coordinator.invalidate();launchGeneration++;libraryGeneration++;deferredPacket=null;deferredHydration=null;document.querySelector('#visual-notice').replaceChildren();},onTrips:openLibrary,onTripView:async next=>{surface=next;await render(packet,{local:true,trace});},onDialogClose:async(_dialog,owner)=>{await safe(owner);},onSync:syncEvents});

installArtFallback(document);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const participants=ids=>(ids??[]).map(id=>{const item=(viewPacket.trip.participants??[]).find(p=>(typeof p==='string'?p:p.id)===id);return typeof item==='object'?item.name??item.id:item??id;}).join(', ');
const navTabs=()=>`<nav class="tabs" aria-label="Trip views"><button id="library">Trips</button><button data-surface="journey" aria-pressed="${surface==='journey'}">Journey</button><button data-surface="itinerary" aria-pressed="${surface==='itinerary'}">Itinerary</button><button data-surface="calendar" aria-pressed="${surface==='calendar'}">Calendar</button><button data-surface="ideas" aria-pressed="${surface==='ideas'}">Ideas</button><select id="perspective" aria-label="Participant perspective"><option value="">Everyone</option>${(packet?.trip?.participants??[]).map(p=>`<option value="${esc(typeof p==='string'?p:p.id)}" ${perspectiveParticipantId===(typeof p==='string'?p:p.id)?'selected':''}>${esc(typeof p==='string'?p:p.name)}</option>`).join('')}</select></nav>`;
const eventCard=(event,artifacts,emphasis='')=>{const nav=navigationFor(event,viewPacket.projectedAt),tickets=(viewPacket.access??[]).some(a=>a.eventId===event.id),time=surface==='journey'?null:eventTime(event),summary=tickets?ticketSummary(viewPacket,event.id,artifacts):null,icon=emphasis==='next'?'':eventIconMarkup(event);return `<article class="event ${emphasis} commitment-${esc(event.commitment??'planned')}${event.pending?' pending':''}${event.pendingConflict?' conflict':''}">${emphasis==='next'?artMarkup(resolveArtwork(event),'event-art')+artMarkup(artwork.stamp.next,'stamp'):'' }<button class="event-open${icon?' has-event-icon':''}" data-event="${esc(event.id)}">${icon}${icon?'<span class="event-copy">':''}<strong>${esc(event.title)}</strong>${event.pendingConflict?'<small>Conflict needs resolution</small>':event.pending?'<small>Pending sync</small>':''}${['optional','cancelled'].includes(event.commitment)?`<small>${esc(event.commitment)}</small>`:''}<span>${surface==='journey'?esc(journeyTime(event,{now:viewPacket.projectedAt})):`${esc(time.departure??time.start??'Timing not set')}${time.arrival?` → ${esc(time.arrival)}`:time.end?` – ${esc(time.end)}`:''}`}</span>${event.movement?`<small>${esc(event.spatial?.origin?.name??event.spatial?.origin??'Origin')} → ${esc(event.spatial?.destination?.name??event.spatial?.destination??'Destination')}</small>`:''}${event.participants?.length?`<small>${esc(participants(event.participants))}</small>`:''}${icon?'</span>':''}</button><div class="actions">${nav?`<a href="${nav}" target="_blank" rel="noopener">Navigate</a>`:''}${tickets?`<button data-tickets="${esc(event.id)}">${esc(summary)}</button>`:''}</div></article>`;};
function currentCard(kind,item){const event=viewPacket.events[item.eventId],loc=item.location,nav=mapUrl(loc),knowledge=(item.knowledge??[]).map(k=>k.content).filter(Boolean).join(' · ');return `<article class="current-card">${artMarkup(artwork.current[kind==='Stay'?'accommodation':'hire'],'state-art')}<b>${kind}</b><strong>${esc(event?.title??kind)}</strong>${loc?`<span>${esc(typeof loc==='string'?loc:loc.name??loc.address??'')}</span>`:''}${knowledge?`<small>${esc(knowledge)}</small>`:''}${item.checkout?`<small>Ends ${esc(localTime(item.checkout,event?.temporal?.endTimezone))}</small>`:''}<div>${nav?`<a href="${nav}" target="_blank" rel="noopener">Navigate</a>`:''}<button data-event="${esc(item.eventId)}">Details</button></div></article>`;}
function journeyMarkup(artifacts){const journey=activeJourney(viewPacket);return `<section class="current"><h2>Current state</h2><div class="current-strip">${journey.current.accommodation.map(x=>currentCard('Stay',x)).join('')}${journey.current.hire.map(x=>currentCard('Hire',x)).join('')}${journey.current.parking.map(k=>`<article class="current-card">${artMarkup(artwork.current.parked,'state-art')}<b>Parking${k.pending?' • pending sync':''}</b><strong>${esc(k.title)}</strong><small>${esc(k.content)}</small><button data-clear-parking="${esc(k.id)}"${parkingCaptureId(k)?` data-capture-id="${esc(parkingCaptureId(k))}"`: ''}>Clear parking</button>${mapUrl(k.locations?.[0])?`<a href="${mapUrl(k.locations[0])}" target="_blank" rel="noopener">Navigate back</a>`:''}</article>`).join('')}${!journey.current.accommodation.length&&!journey.current.hire.length&&!journey.current.parking.length?'<p class="current-empty">No current state</p>':''}</div></section><section><button id="past-toggle">Past · ${journey.past.length} events</button><div id="past" hidden>${journey.past.map(e=>eventCard(e,artifacts)).join('')}</div></section><section><h2>Now</h2>${journey.now.map(e=>eventCard(e,artifacts)).join('')||'<p>Nothing is happening now.</p>'}</section><section><h2>Next</h2>${journey.next?eventCard(journey.next,artifacts,'next'):'<p>No timed next Event.</p>'}</section><section><h2>Later</h2>${journey.later.map(e=>eventCard(e,artifacts)).join('')||'<p>Nothing later yet.</p>'}</section><button class="quick" id="quick">＋ Quick actions</button>`;}
function planningHeader(){const summary=tripPlanningSummary(viewPacket),names=summary.participants.map(p=>typeof p==='object'?p.name??p.id:p).join(', '),span=summary.startDay?`${summary.startDay}${summary.endDay&&summary.endDay!==summary.startDay?` – ${summary.endDay}`:''}`:'Dates not set';return `<section class="trip-overview">${artMarkup(resolveArtwork(viewPacket.trip,{kind:'trip',slot:'hero_asset'})??(surface==='journey'?artwork.brand.hero:null),'trip-hero')}<span class="eyebrow">Field notes · ${esc(summary.lifecycle??'draft')}</span><h1>${esc(summary.title)}</h1><small>${esc(summary.lifecycle??'draft')} · ${esc(span)}</small>${names?`<small>${esc(names)}</small>`:''}</section>`;}
function itineraryMarkup(artifacts){const itinerary=itineraryProjection(viewPacket);const day=group=>`<section class="itinerary-day"><h2>${esc(dayHeading(group.day))}</h2>${group.events.map(({event,parent},i)=>`${parent&&(!i||group.events[i-1].parent?.id!==parent.id)?`<h3 class="composite">${esc(parent.title)}</h3>`:''}${eventCard(event,artifacts)}`).join('')}</section>`;return `${planningHeader()}${itinerary.days.map(day).join('')}${itinerary.unscheduled.length?`<section><h2>Unscheduled</h2>${itinerary.unscheduled.map(event=>eventCard(event,artifacts)).join('')}</section>`:''}<button class="quick" id="add-event">＋ Add event</button>`;}
function calendarMarkup(){
  if(calendarTrip!==viewPacket.trip.id){calendarTrip=viewPacket.trip.id;calendarWeek=null;calendarMode='week';}
  const result=renderCalendar(viewPacket,{mode:calendarMode,week:calendarWeek,now:fixture?.now,esc});
  calendarWeek=result.week;
  return `${planningHeader()}${result.html}<button class="quick" id="add-event">＋ Add event</button>`;
}

let journeySource, journeyArtifacts, boundaryTimer;
const clockNow = () => fixture?.now ?? new Date().toISOString();

function scheduleBoundary() {
  clearTimeout(boundaryTimer);
  if (fixture || document.hidden || interactions.active || !root.querySelector('#journey-sections')) return;
  // Browsers expose no wall-clock-change event. The visible-only check also
  // detects a clock adjustment during long gaps between real boundaries.
  const delay = viewPacket.nextBoundary === null ? 60000 : Math.min(60000,viewPacket.nextBoundary - Date.now());
  boundaryTimer = setTimeout(refreshJourneyClock,Math.max(0,delay));
}

function refreshJourneyClock(wake) {
  clearTimeout(boundaryTimer);
  const region = root.querySelector('#journey-sections');
  if (document.hidden || interactions.active || !journeySource || !packet || knowledgeUI.active) return;
  if (!['journey','itinerary','calendar'].includes(root.dataset.surface)) return;
  const now = clockNow(), at = Date.parse(now);
  const crossed = at < Date.parse(viewPacket.projectedAt) || (viewPacket.nextBoundary !== null && at >= viewPacket.nextBoundary);
  if (wake || crossed) viewPacket = localJourney(packet,journeySource,now);
  if (region && crossed) {
    const expanded = !region.querySelector('#past').hidden;
    const scroll = window.scrollY;
    region.innerHTML = journeyMarkup(journeyArtifacts);
    region.querySelector('#past').hidden = !expanded;
    bindEventControls(region,journeyArtifacts);
    window.scrollTo(0,scroll);
  }
  scheduleBoundary();
}
document.addEventListener('visibilitychange',refreshJourneyClock);
window.addEventListener('pageshow',refreshJourneyClock);
window.addEventListener('focus',refreshJourneyClock);
window.addEventListener('pagehide',() => clearTimeout(boundaryTimer));

async function render(next,{local,synchronized=false,trace:nextTrace,isCurrent=()=>true}){if(knowledgeUI.active)return;if(await store.isTripDeleted(next.trip.id)||!isCurrent())return;if(interactions.active){deferredPacket={tripId:next.trip.id,perspectiveParticipantId:next.perspectiveParticipantId??perspectiveParticipantId,packet:next,local,synchronized};return;}const pending=await store.pending(),tripPending=pending.filter(m=>!m.localKnowledge&&m.arguments?.tripId===next.trip.id),artifacts=await store.getArtifacts(next.trip.id),records=await store.allMutations(),removedEvents=await store.deletedEventIds(next.trip.id);if(await store.isTripDeleted(next.trip.id)||!isCurrent())return;if(interactions.active){deferredPacket={tripId:next.trip.id,perspectiveParticipantId:next.perspectiveParticipantId??null,packet:next,local,synchronized};return;}packet=next;perspectiveParticipantId=next.perspectiveParticipantId??null;trace=nextTrace;deferredHydration=null;journeySource=prepareJourney(next,records,removedEvents);
  journeyArtifacts=artifacts;
  viewPacket=localJourney(next,journeySource,clockNow());status.textContent=tripPending.some(m=>m.state==='conflict')?'Edit conflict • resolution required':tripPending.length?'Saved locally · pending sync':local?'Local trip • syncing in background':synchronized?'Sync complete':'Saved online';root.dataset.surface=surface;root.innerHTML=`${navTabs()}${tripPending.some(m=>m.state==='conflict')?`<section class="conflict-banner" role="status"><strong>Local edit needs review</strong><p>Server changes are safe. Resolve the stale local edit to finish syncing.</p>${tripPending.filter(m=>m.state==='conflict').map(m=>`<button type="button" data-resolve-conflict="${esc(m.id)}">Resolve local edit</button>`).join('')}</section>`:''}${surface==='journey'?planningHeader()+'<div id="journey-sections">'+journeyMarkup(artifacts)+'</div>':surface==='itinerary'?itineraryMarkup(artifacts):calendarMarkup()}<dialog id="details"></dialog><dialog id="door"></dialog><dialog id="quick-dialog"></dialog>`;if(surface==='itinerary'){trace.markFirst('planning_open_start');trace.markFirst('itinerary_visible');}if(surface==='calendar'){trace.markFirst('planning_open_start');trace.markFirst('calendar_visible');}bind(artifacts);scheduleBoundary();document.querySelector('#visual-notice').innerHTML=!navigator.onLine?systemMarkup('offline-ready'):'';}
// The app root also carries data-surface as layout metadata; only tab buttons own navigation.
function bind(artifacts){
root.querySelectorAll('[data-resolve-conflict]').forEach(button=>button.onclick=()=>openRecovery(button.dataset.resolveConflict));
root.querySelectorAll('[data-calendar-mode]').forEach(button=>button.onclick=()=>{calendarMode=button.dataset.calendarMode;render(packet,{local:true,trace});});
root.querySelectorAll('[data-week]').forEach(button=>button.onclick=()=>{calendarWeek=button.dataset.week;render(packet,{local:true,trace});});
document.querySelector('#library')?.addEventListener('click',openLibrary);document.querySelector('#perspective')?.addEventListener('change',event=>switchPerspective(event.target.value||null));root.querySelectorAll('.tabs > button[data-surface]').forEach(button=>button.onclick=async()=>{if(interactions.active)return;surface=button.dataset.surface;if(surface==='ideas')return knowledgeUI.open(packet.trip.id);knowledgeUI.leave();await render(packet,{local:true,trace});});bindEventControls(root,artifacts);}
function bindEventControls(scope,artifacts){
scope.querySelector('#past-toggle')?.addEventListener('click',()=>{const past=scope.querySelector('#past');past.hidden=!past.hidden;});scope.querySelectorAll('[data-event]').forEach(button=>button.onclick=()=>openDetails(button.dataset.event,artifacts));scope.querySelectorAll('[data-tickets]').forEach(button=>button.onclick=()=>openDoor(button.dataset.tickets,artifacts));scope.querySelector('#quick')?.addEventListener('click',openQuick);scope.querySelector('#add-event')?.addEventListener('click',()=>openCreateEvent());scope.querySelectorAll('[data-clear-parking]').forEach(button=>button.onclick=()=>saveParking({operation:'clearCurrentParking',arguments:{tripId:packet.trip.id,...(button.dataset.captureId?{captureId:button.dataset.captureId}:{knowledgeId:button.dataset.clearParking})}}));}
function detailsMarkup(detail,artifacts){const e=detail.event,time=eventTime(e),ticket=detail.access.length?`<button id="passes">Passes · ${esc(ticketSummary(viewPacket,e.id,artifacts))}</button>`:'';return `<button autofocus id="close">Close</button><button id="edit">Edit</button><h2>${esc(e.title)}</h2>${e.pending?'<p>Pending sync</p>':''}${e.description?`<p>${esc(e.description)}</p>`:''}<p>${esc(time.departure??time.start??'Timing not set')}${time.arrival?` → ${esc(time.arrival)}`:time.end?` – ${esc(time.end)}`:''}</p>${e.spatial?.location?`<p>${esc(e.spatial.location.name??e.spatial.location.address??e.spatial.location)}</p>`:''}${e.movement?`<p>${esc(e.spatial?.origin?.name??e.spatial?.origin??'')} → ${esc(e.spatial?.destination?.name??e.spatial?.destination??'')}</p>`:''}${e.participants?.length?`<p>Participants: ${esc(participants(e.participants))}</p>`:''}<p>Commitment: ${esc(e.commitment??'planned')}</p>${detail.knowledge.map(k=>`<p><strong>${esc(k.title)}:</strong> ${esc(k.content)}</p>`).join('')}${e.provenance?.length?`<p>Source: ${esc(e.provenance.map(x=>typeof x==='string'?x:x.label??x.url??'').filter(Boolean).join(', '))}</p>`:''}${ticket}`;}
function openDetails(id,artifacts){if(!interactions.active && surface!=='journey')refreshJourneyClock(true);const owner=interactions.begin('details'),detail=planningDetails(viewPacket,id),d=document.querySelector('#details');if(!detail)return;trace.markFirst('event_details_visible');d.innerHTML=detailsMarkup(detail,artifacts);d.showModal();d.querySelector('#close').onclick=()=>d.close();d.querySelector('#edit').onclick=()=>openEditEvent(detail.event,d,owner);d.querySelector('#passes')?.addEventListener('click',()=>{const doorOwner=interactions.begin('door');d.close();openDoor(id,artifacts,doorOwner);});onDialogClose(d,owner);}
const formValue=(form,name)=>form.elements[name].value.trim();
function eventForm(event={}){const t=event.temporal??{},s=event.spatial??{};return `<form id="event-form"><label>Title<input name="title" required value="${esc(event.title??'')}"></label><label>Description<textarea name="description">${esc(event.description??'')}</textarea></label><label>Start<input name="start" type="datetime-local" min="1900-01-01T00:00" max="2100-12-31T23:59" value="${esc(localDateTimeValue(t.start,t.startTimezone))}"></label><div class="timezone-picker"><label><span data-zone-label>Timezone</span><input type="search" data-zone-search="startTimezone" aria-label="Search timezone cities" placeholder="Search cities" autocomplete="off"></label><select name="startTimezone" aria-label="Timezone"></select><small data-zone-mode></small></div><label>End<input name="end" type="datetime-local" min="1900-01-01T00:00" max="2100-12-31T23:59" value="${esc(localDateTimeValue(t.end,t.endTimezone))}"></label><div class="timezone-picker" data-end-zone hidden><label>Arrival timezone<input type="search" data-zone-search="endTimezone" aria-label="Search arrival timezone cities" placeholder="Search cities" autocomplete="off"></label><select name="endTimezone" aria-label="Arrival timezone"></select></div><label><input name="movement" type="checkbox" ${event.movement?'checked':''}> Movement</label><label>Location<input name="location" value="${esc(s.location?.address??s.location?.name??'')}"></label><label>Origin<input name="origin" value="${esc(s.origin?.address??s.origin?.name??s.origin??'')}"></label><label>Destination<input name="destination" value="${esc(s.destination?.address??s.destination?.name??s.destination??'')}"></label><label>Participants (IDs, comma separated)<input name="participants" value="${esc((event.participants??[]).join(', '))}"></label><label>Commitment<select name="commitment">${['optional','planned','confirmed','completed','cancelled'].map(x=>`<option ${event.commitment===x?'selected':''}>${x}</option>`).join('')}</select></label><label>Visual illustration<select name="visualRole">${EVENT_VISUAL_ROLES.map(role=>`<option value="${role}" ${eventVisualRole(event)===role?'selected':''}>${eventVisualLabel(role)}</option>`).join('')}</select></label><label>Calendar color<select name="calendarColor"><option value="">Default</option>${EVENT_COLORS.map(c=>`<option value="${c.id}" ${event.visual?.color===c.id?'selected':''}>${c.label}</option>`).join('')}</select></label><button type="button" data-save-event>Save</button></form>`;}
function formEvent(form,existing={}){if(!formValue(form,'title'))throw new TypeError('Event title is required');const movement=form.elements.movement.checked,location=formValue(form,'location'),origin=formValue(form,'origin'),destination=formValue(form,'destination'),startZone=formValue(form,'startTimezone'),endZone=movement?formValue(form,'endTimezone'):startZone,old=existing.temporal??{};const temporal={};for(const name of ['start','end'])if(form.elements[name].validity.badInput)throw new TypeError('Complete or clear the '+name+' date and time.');if(formValue(form,'start'))temporal.start=old.start&&formValue(form,'start')===localDateTimeValue(old.start,startZone)&&(!old.startTimezone||old.startTimezone===startZone)?old.start:zonedDateTimeToIso(formValue(form,'start'),startZone);else if(old.start&&!startZone)temporal.start=old.start;if(formValue(form,'end'))temporal.end=old.end&&formValue(form,'end')===localDateTimeValue(old.end,endZone)&&(!old.endTimezone||old.endTimezone===endZone)?old.end:zonedDateTimeToIso(formValue(form,'end'),endZone);else if(old.end&&!endZone)temporal.end=old.end;if(startZone)temporal.startTimezone=startZone;else if(old.startTimezone)temporal.startTimezone=old.startTimezone;if(endZone)temporal.endTimezone=endZone;else if(old.endTimezone)temporal.endTimezone=old.endTimezone;validateTemporal(temporal);const spatial=movement?{...(origin?{origin:{address:origin}}:{}),...(destination?{destination:{address:destination}}:{})}:{...(location?{location:{address:location}}:{})};return {title:formValue(form,'title'),description:formValue(form,'description')||null,temporal,spatial,movement,participants:formValue(form,'participants').split(',').map(x=>x.trim()).filter(Boolean),visual:{...(existing.visual??{}),visual_role:formValue(form,'visualRole'),color:formValue(form,'calendarColor')||null},commitment:formValue(form,'commitment'),accommodation:Boolean(existing.accommodation),hire:Boolean(existing.hire)};}
function bindEventEditor(d,event,save){
  const form=d.querySelector('#event-form');
  installTimezonePicker(form,viewPacket,event);
  const message=d.querySelector('#edit-message');message.setAttribute('role','alert');
  form.addEventListener('invalid',()=>{message.textContent='Check the highlighted field. Enter complete dates and times between 1900 and 2100.';},true);
  installExplicitSave(form,async()=>{message.textContent='';try{const input=formEvent(form,event);trace.mark('event_save_start');await save(input);trace.mark('edit_saved_local');trace.measure('event_local_save','event_save_start','edit_saved_local');lastEventSaveMs=trace.measures.event_local_save;d.close();}catch(error){message.textContent=error.message;}});
  d.querySelector('#close').onclick=()=>d.close();
}
function openEditEvent(event,d,owner){d.innerHTML=`<button type="button" id="close">Close</button><h2>Edit Event</h2>${eventForm(event)}<p id="edit-message"></p>`;trace.markFirst('edit_open');bindEventEditor(d,event,patch=>submitMutation({operation:'updateEvent',arguments:{tripId:packet.trip.id,eventId:event.id,patch,expectedRevision:event.revision}},event));installEventDeletion({dialog:d,event,tripId:packet.trip.id,api,store,esc,onDeleted:async result=>{launchGeneration++;deferredPacket=null;deferredHydration=null;clearTimeout(undoTimer);confirmation.hidden=true;interactions.release(owner);d.close();packet=withoutDeletedEvents(packet,result.eventIds);await render(packet,{local:true,trace});status.textContent=result.cleanupPending?'Event deleted · some stored files need server cleanup':'Event deleted';deletionChannel?.postMessage({tripId:packet.trip.id,eventIds:result.eventIds});void launch(packet.trip.id,perspectiveParticipantId,false);}});}
function openCreateEvent(owner=interactions.begin('edit')){const d=document.querySelector('#quick-dialog');d.innerHTML=`<button type="button" id="close">Close</button><h2>Add Event</h2>${eventForm({commitment:'planned'})}<p id="edit-message"></p>`;d.showModal();trace.markFirst('edit_open');bindEventEditor(d,{},event=>submitMutation({operation:'createEvent',arguments:{tripId:packet.trip.id,event}}));onDialogClose(d,owner);}
async function openRecovery(id){
  if(interactions.active)return;
  const owner=interactions.begin('conflict'),d=document.querySelector('#details');
  try{
    await openConflictRecovery({id,store,packet,api,dialog:d,esc,
      onResolved:async()=>{await adoptMutation(packet,true);if(navigator.onLine)syncEvents();},
      onReedit:async event=>{deferredPacket??={tripId:packet.trip.id,perspectiveParticipantId,packet,local:true};openEditEvent(event,d,owner);}});
    d.showModal();onDialogClose(d,owner);
  }catch(error){interactions.release(owner);status.textContent=error.message;}
}

async function saveParking(mutation){
  await store.enqueue(mutation);
  if(interactions.active)deferredPacket={tripId:packet.trip.id,perspectiveParticipantId,packet,local:true};
  else {await render(packet,{local:true,trace});if(navigator.onLine)syncEvents();}
}
async function adoptMutation(next,local){
  if(interactions.active)deferredPacket={tripId:next.trip.id,perspectiveParticipantId,packet:next,local};
  else await render(next,{local,trace});
}
function syncEvents(){return launch(undefined,undefined,true,null,'mutation');}
async function replayPending(attempt,isCurrent,tripId){
  const rows=await store.allMutations();
  if(!rows.some(r=>!['resolved','conflict'].includes(r.state)&&(r.state!=='acknowledged'||r.localKnowledge&&!r.reconciled)))return;
  const session=await knowledgeUI.restoreSession(),network=knowledgeUI.network.forOwner(session.ownerId);
  if(!fixtureMode){
    attempt.phase='identity_verification';
    const response=await syncResponse('/client/identity','identity_verification',{signal:AbortSignal.timeout(15000),attempt});
    const identity=await response.json();
    if(!identity.ownerId||(packet?.trip.id===tripId&&packet.trip.ownerId&&packet.trip.ownerId!==identity.ownerId))throw new SyncFailure(attempt.phase,'authentication','authentication_failed');
  }
  attempt.phase='mutation_replay';
  const guard=fn=>(...args)=>{if(!isCurrent())throw new SyncFailure('mutation_replay','cancelled','superseded');return fn(...args);};
  const remaining=await replayQueue(store,{mutate:guard(api.mutate),identity:guard(network.identity),get:guard(network.get),association:guard(network.association)},session,isCurrent,tripId);
  attempt.pendingAfterReplay=remaining.filter(r=>r.state!=='conflict'&&(!r.arguments?.tripId||r.arguments.tripId===tripId)).length;
}
let undoTimer;
const confirmation=document.createElement('aside');confirmation.id='event-confirmation';confirmation.hidden=true;document.body.append(confirmation);
function savedNotice(record){
  clearTimeout(undoTimer);confirmation.hidden=false;confirmation.innerHTML='<span role="status">Saved</span> · <button type="button">Undo</button>';
  confirmation.querySelector('button').onclick=async()=>{
    if(interactions.active)return;
    const button=confirmation.querySelector('button');button.disabled=true;
    try{await undoEvent(store,record.id);await adoptMutation(packet,true);confirmation.innerHTML='<span role="status">Undone</span>';syncEvents();}
    catch(error){confirmation.textContent=error.message;}
  };
  undoTimer=setTimeout(()=>{confirmation.hidden=true;},Math.max(0,record.undoUntil-Date.now()));
}
async function submitMutation(mutation,before=null){
  if(['createEvent','updateEvent'].includes(mutation.operation)){
    const record=await recordEvent(store,mutation,before);await adoptMutation(packet,true);savedNotice(record);if(navigator.onLine)syncEvents();return;
  }
  return submitOtherMutation(mutation);
}
async function submitOtherMutation(mutation){
  await store.enqueue(mutation);await adoptMutation(packet,true);if(navigator.onLine)syncEvents();
}
function ticketDetailsMarkup(entry,event,entries) {
  if(!entry.isEventTicket&&!entry.ticketDetails)return '';
  const details=entry.ticketDetails??{};
  const seats=details.seats?.map(assignment=>{
    const text=[['Section',assignment.section],['Level',assignment.level],['Row',assignment.row],['Seat',assignment.seat]]
      .filter(([,value])=>value).map(([label,value])=>label+' '+value).join(' · ');
    const mapped=entries.find(ticket=>ticket.id===assignment.admissionId);
    return `<li>${mapped&&(entry.sharedTicket||mapped!==entry||details.seats.length>1)?`<strong>${esc(mapped.label)}</strong> · `:''}${esc(text)}</li>`;
  });
  const seating=seats?.length?`<ul>${seats.join('')}</ul>`:`<p>${details.generalAdmission?'General admission':'Seat assignment unavailable'}</p>`;
  const location=event.spatial?.location;
  const venue=typeof location==='string'?location:location?.name??location?.address;
  const {start,startTimezone}=event.temporal??{};
  const reservation=[
    ['Confirmation',details.confirmationReference??event.booking?.confirmationReference],
    ['Venue',venue],
    ['Time',startTimezone?localTime(start,startTimezone):null],
  ].filter(([,value])=>typeof value==='string'&&value.trim());
  return `<section class="ticket-details" aria-label="Ticket details">${seating}${reservation.length?`<dl>${reservation.map(([label,value])=>`<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`:''}</section>`;
}
async function drawCode(entry){const host=document.querySelector('#code');if(!entry.artifact?.code)return;const {format,value}=entry.artifact.code;if(format==='qr'){const canvas=document.createElement('canvas');await QRCode.toCanvas(canvas,value,{width:300,margin:1});host.replaceChildren(canvas);}else{const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');JsBarcode(svg,value,{format:format==='code128'?'CODE128':format.toUpperCase(),displayValue:true,width:2,height:120});host.replaceChildren(svg);}}
async function openDoor(eventId,artifacts,owner=interactions.begin('door')){door={eventId,index:0};trace.markFirst('door_mode_open_start');const d=document.querySelector('#door');d.showModal();let imageURL;d.addEventListener('close',()=>{if(imageURL)URL.revokeObjectURL(imageURL);},{once:true});const show=async()=>{if(imageURL){URL.revokeObjectURL(imageURL);imageURL=null;}const entries=doorEntries(viewPacket,eventId,artifacts),entry=entries[door.index];trace.markFirst('ticket_artifact_lookup_complete');const external=entry.appUrl?`<a href="${esc(entry.appUrl)}" target="_blank" rel="noopener">Open venue app</a>`:entry.sourceUrl?`<a href="${esc(entry.sourceUrl)}" target="_blank" rel="noopener">Open ticket source</a>`:'';d.innerHTML=`<button id="close">Close</button><h1>${esc(viewPacket.events[eventId].title)}</h1><p>${door.index+1} of ${entries.length} · ${esc(entry.label)}</p><div id="code" class="ticket">${entry.status==='external_dynamic'?'Requires venue app':entry.ready?'Loading ticket…' :systemMarkup('missing-artifact')}</div><div class="door-actions"><button id="prev" ${door.index?'':'disabled'}>Previous</button><button id="next" ${door.index<entries.length-1?'':'disabled'}>Next</button>${entry.cache&&entry.ready?'<button id="original">Open original</button>':''}${external}</div>${ticketDetailsMarkup(entry,viewPacket.events[eventId],entries)}`;if(entry.cache&&entry.ready&&['image/png','image/jpeg'].includes(entry.cache.mediaType)){const img=document.createElement('img');img.alt='Original ticket • '+entry.label;imageURL=URL.createObjectURL(new Blob([entry.cache.data],{type:entry.cache.mediaType}));img.src=imageURL;d.querySelector('#code').replaceChildren(img);trace.markFirst('ticket_visible');trace.markFirst('door_mode_interactive');}else if(entry.artifact?.code&&entry.ready){await drawCode(entry);trace.markFirst('ticket_visible');trace.markFirst('door_mode_interactive');}else if(entry.cache&&entry.ready){d.querySelector('#code').textContent='Cached original ticket ready';trace.markFirst('ticket_visible');trace.markFirst('door_mode_interactive');}d.querySelector('#prev').onclick=()=>{door.index--;show();};d.querySelector('#next').onclick=()=>{door.index++;show();};d.querySelector('#original')?.addEventListener('click',()=>openOriginal(entry));d.querySelector('#close').onclick=()=>d.close();};await show();onDialogClose(d,owner);}
function openOriginal(entry){window.open(URL.createObjectURL(new Blob([entry.cache.data],{type:entry.cache.mediaType})),'_blank','noopener');}
function openQuick(){const owner=interactions.begin('quick'),d=document.querySelector('#quick-dialog');d.innerHTML=`<button id="close">Close</button><h2>Quick actions</h2><button id="add-event">Add event</button><button id="location">Save this location</button><button id="parking">I parked here</button><p id="quick-message"></p>`;d.showModal();d.querySelector('#close').onclick=()=>d.close();d.querySelector('#add-event').onclick=()=>{const editOwner=interactions.begin('edit');d.close();openCreateEvent(editOwner);};d.querySelector('#location').onclick=()=>capture('location');d.querySelector('#parking').onclick=()=>capture('parking');onDialogClose(d,owner);}
async function capture(kind){try{const point=await requestLocation(navigator.geolocation);await (kind==='parking'?saveParking:submitMutation)({operation:kind==='parking'?'setCurrentParking':'createKnowledge',arguments:{tripId:packet.trip.id,knowledge:{title:kind==='parking'?'Current parking':'Saved location',content:kind==='parking'?'Saved parking location':'Saved current location',locations:[point],sources:kind==='parking'?[{type:'porter-parking-capture',id:crypto.randomUUID()}]:[],tags:kind==='parking'?['parking','current']:[]}}});document.querySelector('#quick-dialog')?.close();}catch(error){document.querySelector('#quick-message').textContent=error.message;}}
const participantRows=(people=[])=>people.map(person=>`<label>${esc(person.name??person)}<input data-participant-id="${esc(person.id??newParticipantId())}" value="${esc(person.name??person)}"></label>`).join('');
const readParticipants=dialog=>normalizeParticipants([...dialog.querySelectorAll('[data-participant-id]')].map(input=>({id:input.dataset.participantId,name:input.value})));
let libraryGeneration=0;
async function openLibrary(options={}){knowledgeUI.leave();const generation=++libraryGeneration;if(interactions.active){status.textContent='Finish the current interaction before switching Trips.';return;}if(!options.track)coordinator.invalidate();launchGeneration++;root.dataset.surface='library';trace?.markFirst('trip_library_visible');const draw=async()=>{const rows=await store.listTripIndex(),lifecycle=['active','upcoming','draft','archived'],rowMarkup=row=>`<article class="event"><button data-trip="${esc(row.id)}"><strong>${esc(row.title)}</strong>${row.id===packet?.trip?.id?'<small>Currently open on this device</small>':''}<small>${esc(row.lifecycle??'draft')} · ${(row.participants??[]).map(p=>esc(p.name??p)).join(', ')}</small><small>${row.usable?'Available offline':'Needs sync'}${row.lastSync?` · synced ${esc(row.lastSync)}`:''}</small></button><button data-trip-edit="${esc(row.id)}">Edit</button></article>`;if(generation!==libraryGeneration||root.dataset.surface!=='library'||interactions.active)return;root.innerHTML=`<section><h1>Trips</h1><button id="knowledge-library">Knowledge Library</button>${rows.length?lifecycle.map(state=>{const group=rows.filter(row=>(row.lifecycle??'draft')===state);return group.length?`<section class="trip-library-group"><h2>${esc(state[0].toUpperCase()+state.slice(1))}</h2>${group.map(rowMarkup).join('')}</section>`:'';}).join(''):systemMarkup('no-active-trip')}<button id="create-trip">Create Trip</button><p id="library-message"></p></section><dialog id="library-dialog"></dialog>`;root.querySelectorAll('[data-trip]').forEach(button=>button.onclick=()=>selectTrip(button.dataset.trip));root.querySelectorAll('[data-trip-edit]').forEach(button=>button.onclick=()=>openTripEdit(button.dataset.tripEdit));root.querySelector('#create-trip').onclick=openCreateTrip;root.querySelector('#knowledge-library').onclick=()=>knowledgeUI.open();};await draw();if(navigator.onLine){const refresh=api.trips().then(async trips=>{for(const trip of trips)await store.upsertTripIndex(trip);if(!interactions.active&&generation===libraryGeneration)await draw();}).catch(()=>{const message=root.querySelector('#library-message');if(message)message.textContent='Online Trip refresh unavailable; showing local library. Try Sync again.';return false;});if(options.track)return (await refresh)!==false;}else if(options.track)return false;}
async function selectTrip(tripId){if(interactions.active)return;knowledgeUI.leave();surface='journey';libraryGeneration++;const cached=await store.getPacket(tripId,null);if(!navigator.onLine&&!hasUsableLocalPacket(cached)){status.textContent='This Trip needs an online sync before it can open offline.';return;}if(hasUsableLocalPacket(cached)){deferredPacket=null;perspectiveParticipantId=null;await store.setActiveTrip(tripId,null);}trace?.markFirst('trip_switch_start');await launch(tripId,null);}
async function switchPerspective(next){if(interactions.active){status.textContent='Finish the current interaction before changing perspective.';return;}const cached=await store.getPacket(packet.trip.id,next);if(!hasUsableLocalPacket(cached)&&!navigator.onLine){status.textContent='This perspective needs an online sync first.';return;}if(hasUsableLocalPacket(cached)){deferredPacket=null;perspectiveParticipantId=next;await store.setActiveTrip(packet.trip.id,next);}trace.markFirst('perspective_switch_start');await launch(packet.trip.id,next);trace.markFirst('perspective_packet_visible');}
function openCreateTrip(){const owner=interactions.begin('trip-edit'),d=document.querySelector('#library-dialog');d.innerHTML=`<button id="close">Close</button><h2>Create Trip</h2><form id="trip-form"><label>Title<input name="title" required></label><label>Lifecycle<select name="lifecycle"><option selected>draft</option><option>upcoming</option><option>active</option></select></label><div id="trip-participants"></div><button type="button" id="add-person">Add participant</button><button>Create</button></form><p id="trip-message"></p>`;d.showModal();d.querySelector('#close').onclick=()=>d.close();d.querySelector('#add-person').onclick=()=>{d.querySelector('#trip-participants').insertAdjacentHTML('beforeend',participantRows([{id:newParticipantId(),name:''}]));};d.querySelector('#trip-form').onsubmit=async event=>{event.preventDefault();if(!navigator.onLine){d.querySelector('#trip-message').textContent='Trip creation needs a connection.';return;}try{const created=await api.mutate({operation:'createTrip',arguments:{trip:{title:event.currentTarget.title.value.trim(),lifecycle:event.currentTarget.lifecycle.value,participants:readParticipants(d)}}});d.close();await selectTrip(created.id);}catch(error){d.querySelector('#trip-message').textContent=error.message;}};onDialogClose(d,owner);}
async function openTripEdit(tripId){if(interactions.active)return;const owner=interactions.begin('trip-edit');const cached=await store.getPacket(tripId,null),trip=cached?.packet?.trip??(await store.listTripIndex()).find(row=>row.id===tripId);if(!trip){interactions.release(owner);return;}const d=document.querySelector('#library-dialog');d.innerHTML=`<button id="close">Close</button><h2>Edit Trip</h2><form id="trip-form"><label>Title<input name="title" required value="${esc(trip.title)}"></label><label>Lifecycle<select name="lifecycle">${['draft','upcoming','active','archived'].map(value=>`<option ${trip.lifecycle===value?'selected':''}>${value}</option>`).join('')}</select></label><div id="trip-participants">${participantRows(trip.participants??[])}</div><button type="button" id="add-person">Add participant</button><button>Save</button></form><p id="trip-message"></p>`;d.showModal();d.querySelector('#close').onclick=()=>d.close();d.querySelector('#add-person').onclick=()=>d.querySelector('#trip-participants').insertAdjacentHTML('beforeend',participantRows([{id:newParticipantId(),name:''}]));d.querySelector('#trip-form').onsubmit=async event=>{event.preventDefault();const people=readParticipants(d);for(const person of trip.participants??[])if(!people.some(p=>p.id===person.id)&&cached&&!participantRemovalAllowed(cached.packet,person.id)){d.querySelector('#trip-message').textContent=`${person.name} is referenced by Events and cannot be removed yet.`;return;}try{const changed=await api.mutate({operation:'updateTrip',arguments:{tripId,patch:{title:event.currentTarget.title.value.trim(),lifecycle:event.currentTarget.lifecycle.value,participants:people},expectedRevision:trip.revision}});await store.upsertTripIndex(changed,{usable:Boolean(cached?.meta?.usable)});d.close();if(packet?.trip?.id===tripId)await launch(tripId,perspectiveParticipantId);else await openLibrary();}catch(error){d.querySelector('#trip-message').textContent=error.code==='revision_conflict'?'Trip edit conflict • resolution required':error.message;}};installTripDeletion({dialog:d,trip,cached:cached?.packet,api,store,esc,onDeleted:async(id,result)=>{deferredPacket=null;deferredHydration=null;launchGeneration++;interactions.release(owner);d.close();await leaveDeletedTrip(id);status.textContent=result.cleanupPending?'Trip deleted · some stored files need server cleanup':'Trip deleted';deletionChannel?.postMessage({tripId:id});}});onDialogClose(d,owner);}
// A queued close event can belong to Quick Actions before the same dialog is
// reopened as an editor. Do not release the new owner until it actually closes.
function onDialogClose(dialog,owner){const close=()=>{if(dialog.open)return;dialog.removeEventListener('close',close);safe(owner);};dialog.addEventListener('close',close);}
async function safe(owner){if(!interactions.owns(owner))return;const generation=authGeneration,isCurrent=()=>generation===authGeneration;const candidate=deferredPacket;deferredPacket=null;await releaseAndAdoptIfSafe(interactions,owner,candidate,async next=>{
    if(next.tripId!==(hydratingTrip??packet?.trip?.id))return;
    const saved=next.synchronized?await store.getPacket(next.tripId,next.perspectiveParticipantId):null;
    if(!isCurrent()||next.synchronized&&!saved?.meta?.usable)return;
    await render(saved?.packet??next.packet,{local:next.local??false,synchronized:next.synchronized,trace,isCurrent});
    if(next.attempt&&isCurrent()&&!interactions.active){next.attempt.adoption='adopted';saveAttempt(next.attempt);}
  });if(!isCurrent())return;if(!interactions.active){refreshJourneyClock();if(packet?.trip?.id&&await store.isTripDeleted(packet.trip.id)){if(!interactions.active)await leaveDeletedTrip(packet.trip.id);return;}if(deferredHydration){const h=deferredHydration;hydrationState(h.phase,h.trace,h.error);}await updates?.safe();if(isCurrent()&&!handoff&&!coordinator.active&&navigator.onLine&&(await store.pending()).length&&isCurrent())syncEvents();}}
function hydrationState(phase,nextTrace,error){
  trace=nextTrace;hydratingTrip=trace.context.tripId;hydratingPerspective=trace.context.perspectiveParticipantId;if(interactions.active){deferredHydration={phase,trace:nextTrace,error};status.textContent=phase==='failed'?'Trip preparation failed':phase;return;}deferredHydration=null;root.dataset.surface='preparing';
  root.innerHTML=`<section class="preparing-trip" role="status"><h1>${phase==='failed'?'Trip could not be prepared':'Preparing trip…'}</h1><p>${phase==='failed'?esc(error?.message??'Connect and try again.'):esc(phase)}</p>${phase==='failed'?'<button id="retry-trip">Retry</button><button id="back-trips">Trips</button>':''}</section>`;
  root.querySelector('#retry-trip')?.addEventListener('click',()=>launch(hydratingTrip,hydratingPerspective,true,null,'explicit_retry'));
  root.querySelector('#back-trips')?.addEventListener('click',openLibrary);
}
let hydratingTrip=null,hydratingPerspective=null,deferredHydration=null;
let launchGeneration=0;
function launch(tripId,perspective,replay=true,intentId=null,trigger='selection'){
  const id=tripId??(location.hash.slice(1)||hydratingTrip||packet?.trip.id||null);
  const view=!tripId&&knowledgeUI.active?'knowledge':!tripId&&root.dataset.surface==='library'?'library':'trip';
  return coordinator.request({id,perspective:perspective===undefined&&id&&id===hydratingTrip?hydratingPerspective:perspective,view,authGeneration,intentId},trigger);
}
function saveAttempt(attempt){
  void store.recordSync?.({...structuredClone(attempt),tripId:correlationId(attempt.tripId),perspective:correlationId(attempt.perspective)}).catch(()=>{});
}
const coordinator=new Coordinator(async(scope,trigger,signal,retry)=>{
  const attempt=createSyncAttempt();latestAttempt=attempt;
  Object.assign(attempt,{trigger,retry,startedAt:new Date().toISOString(),tripId:scope.id,perspective:scope.perspective});
  let ok=false;
  try{
    const identity=pendingIdentity;
    if(identity&&!identity.verified){
      attempt.intentId=identity.intentId;attempt.phase='identity_verification';
      await knowledgeUI.signedIn();
      if(signal.aborted||!identity.current())return {ok:false};
      identity.mark('identity_verified');identity.mark('sync_started');identity.verified=true;
    }
    if(scope.view==='trip')ok=(await executeTrip(scope.id,scope.perspective,scope.intentId,signal,attempt))!==false;
    else{
      if(scope.view==='knowledge'&&navigator.onLine&&trigger==='manual')await knowledgeUI.signedIn();
      await replayPending(attempt,()=>!signal.aborted,scope.id);
      if(signal.aborted)return {ok:false};
      if(scope.view==='knowledge'){await knowledgeUI.draw();ok=true;}else ok=(await openLibrary({track:true}))!==false;
    }
    if(ok&&!signal.aborted)lastRequestError=null;
  }catch(error){attempt.failure=(error instanceof SyncFailure?error:new SyncFailure(attempt.phase,'network','network_error')).summary();}
  finally{
    attempt.finishedAt=new Date().toISOString();
    if(signal.aborted)attempt.state='cancelled';else if(attempt.state==='running')attempt.state=ok?'succeeded':'failed';
    saveAttempt(attempt);updateSyncDetails();
  }
  const remaining=Math.ceil(((coordinator.rateUntil??0)-Date.now())/1000);
  if(!signal.aborted&&pendingIdentity?.current()&&remaining<=0){
    if(!handoff)pendingIdentity.mark(ok&&!attempt.pendingAfterReplay?'sync_completed':'sync_failed');
    pendingIdentity=null;
  }
  if(remaining>0)return {ok:false,failure:{status:429,retryAfterSeconds:remaining}};
  return {ok:ok&&!signal.aborted&&!attempt.pendingAfterReplay,failure:attempt.failure??(attempt.pendingAfterReplay?{category:'network'}:null)};
},()=>navigator.onLine&&!document.hidden);
async function executeTrip(tripId,perspective,intentId,signal,attempt){
  deferredPacket=null;deferredHydration=null;const generation=++launchGeneration,isCurrent=()=>!signal.aborted&&generation===launchGeneration;
  if(intentId)attempt.intentId=intentId;latestAttempt=attempt;
  try{
    const selection=await store.getActiveSelection();
    tripId=tripId??selection?.tripId;
    if(perspective===undefined && selection && selection.tripId===tripId)perspective=selection.perspectiveParticipantId;
    const deleted=tripId&&await store.isTripDeleted(tripId);
    if(!isCurrent()){attempt.state='cancelled';return false;}
    if(deleted){attempt.state='skipped';await leaveDeletedTrip(tripId);return false;}
  }catch{
    if(!isCurrent())return false;
    attempt.state='failed';
    attempt.failure=new SyncFailure('cache_read','persistence','local_read_failed').summary();
    status.textContent=attempt.failure.message;
    return false;
  }
  hydratingTrip=tripId;hydratingPerspective=perspective;
  const run=await startLocalFirst({store,tripId,perspectiveParticipantId:perspective,api,isCurrent,attempt,signal,beforePacket:()=>{if(!navigator.onLine)throw new SyncFailure('trip_retrieval','network','network_error');return replayPending(attempt,isCurrent,tripId);},
    onHydration:(...args)=>{if(isCurrent())hydrationState(...args);},
    render:(next,options)=>{if(isCurrent())return render(next,{...options,isCurrent});},canAdopt:()=>!interactions.active,
    onDeferred:next=>{if(!isCurrent())return false;deferredPacket={attempt,tripId:next.trip.id,perspectiveParticipantId:next.perspectiveParticipantId??null,packet:next,synchronized:true};status.textContent='Update ready when you finish';},
    trace:new PerformanceTrace({revision:__PORTER_REVISION__,eventLocalSaveMs:lastEventSaveMs,online:navigator.onLine,pwa:matchMedia('(display-mode:standalone)').matches})});
  if(!isCurrent())return false;activeRun=run;
  if(!run.tripId&&attempt.state==='skipped'){if(navigator.onLine)await replayPending(attempt,isCurrent,null);return isCurrent()&&await openLibrary({track:true});}
  if(run.local?.meta?.usable){perspectiveParticipantId=run.perspectiveParticipantId;if(location.hash!=='#'+run.tripId)history.replaceState(null,'','#'+run.tripId);}
  const outcome=await run.sync;if(!isCurrent())return false;
  if(!outcome.ok){
    if(outcome.error.category==='cancelled')return false;
    const retained=run.local?.meta?.usable;
    if(outcome.error.status)lastRequestError={status:outcome.error.status,code:outcome.error.code,requestId:outcome.error.requestId};
    status.textContent=retained?`Sync failed · local data retained · ${outcome.error.message}`:'Trip preparation failed · Retry';
    document.querySelector('#visual-notice').innerHTML=packet?systemMarkup(navigator.onLine?'sync-failed':'offline-ready'):'';
    return false;
  }
  perspectiveParticipantId=run.perspectiveParticipantId;if(location.hash!=='#'+run.tripId)history.replaceState(null,'','#'+run.tripId);await retireEventReceipts(store,outcome.packet);await retireParkingReceipts(store,outcome.packet);
  return isCurrent();
}
async function leaveDeletedTrip(id){launchGeneration++;libraryGeneration++;deferredPacket=null;deferredHydration=null;hydratingTrip=null;confirmation.hidden=true;clearTimeout(undoTimer);if(packet?.trip?.id===id){packet=null;viewPacket=null;activeRun=null;perspectiveParticipantId=null;}if(location.hash==='#'+id)history.replaceState(null,'',location.pathname+location.search);await openLibrary();}
const deletionChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('porter-trip-removal'):null;
deletionChannel?.addEventListener('message',async event=>{const id=event.data?.tripId;if(event.data?.eventIds&&packet?.trip.id===id){await render(packet,{local:true,trace});return;}if(!id||!await store.isTripDeleted(id))return;if(!interactions.active&&(packet?.trip.id===id||root.dataset.surface==='library'))await leaveDeletedTrip(id);});
if(fixtureMode){
  const controls=document.createElement('div');controls.className='fixture-controls';
  controls.innerHTML='<strong>DEVELOPMENT FIXTURE · no production data</strong><label>State <select id="fixture-state">'+['ready','partial','missing','dynamic','pending','conflict','failed','syncing','empty'].map(s=>'<option '+(s===fixtureState?'selected':'')+'>'+s+'</option>').join('')+'</select></label><button id="fixture-library">Library</button>';
  document.body.prepend(controls);
  controls.querySelector('select').onchange=e=>location.search='?porter-fixture='+e.target.value;
  controls.querySelector('button').onclick=openLibrary;

}
if(!fixtureMode)installSignIn({button:document.querySelector('#account'),interactions,onClose:safe,onAuthentication:noteAuthentication,onPostLoginFailure:()=>{status.textContent='Signed in · could not start synchronization. Try Sync again.';},onSignedIn:signInSync,onDisconnected:()=>knowledgeUI.disconnected()});
if(new URLSearchParams(location.search).get('porter-diagnostics')==='1')installDiagnostics(async()=>diagnosticsSnapshot({store,packet,viewPacket,activeRun,trace,revision:__PORTER_REVISION__,online:navigator.onLine,sw:await workerIdentity(),swError,lastError:lastRequestError,attempt:latestAttempt,authentication:lastAuthentication,update:updates?.snapshot()}));
const details=document.querySelector('#sync-details');
async function updateSyncDetails(){
  if(!details.open)return;
  const cached=hydratingTrip?await store.getPacket(hydratingTrip,hydratingPerspective):null;
  const facts=[navigator.onLine?'Online':'Offline',cached?.meta.lastVerifiedSync?'Verified '+new Date(cached.meta.lastVerifiedSync).toLocaleString():'No verified sync yet'];
  if(cached?.packet.generatedAt)facts.push('Source age '+Math.max(0,Math.floor((Date.now()-Date.parse(cached.packet.generatedAt))/60000))+' min');
  if(coordinator.last?.exhausted)facts.push('Automatic retries paused · tap Sync to try again');
  if(coordinator.rateUntil>Date.now())facts.push('Sync deferred until '+new Date(coordinator.rateUntil).toLocaleTimeString());
  facts.push((await store.pending()).length+' pending changes');
  if(latestAttempt?.state==='running')facts.push('Synchronizing');
  if(latestAttempt?.failure)facts.push(latestAttempt.failure.message);
  if(lastAuthentication?.state==='renewing')facts.push('Recovering session');
  if(lastAuthentication?.state==='signed_out'||lastAuthentication?.outcome==='authentication_failed')facts.push('Sign in to sync');
  if(deferredPacket?.synchronized)facts.push('Update ready after this interaction');
  details.querySelector('p').textContent=facts.join(' · ');
}
details.ontoggle=updateSyncDetails;
const signalSync=trigger=>{
  if((lastAuthentication?.state==='signed_out'||lastAuthentication?.outcome==='authentication_failed')&&!['manual','signin','startup'].includes(trigger))return Promise.resolve(false);
  return launch(undefined,undefined,true,null,trigger);
};
addEventListener('online',async()=>{if(!handoff)signalSync((await store.pending()).some(r=>r.state!=='conflict')&&!coordinator.last?.blocked?'mutation':'online');});
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!handoff)signalSync('foreground');});
addEventListener('pageshow',event=>{if(event.persisted&&!handoff)signalSync('restore');});
signalSync('startup');document.querySelector('#refresh').onclick=()=>handoff??signalSync('manual');
if(!import.meta.env.DEV&&'serviceWorker'in navigator)updates=installUpdates({interactions,revision:__PORTER_REVISION__,onError:error=>{swError=error;}});
