import { test, expect } from '@playwright/test';

async function diagnostics(page){
  const panel=page.locator('#porter-diagnostics');
  await panel.locator('[data-refresh]').evaluate(button=>button.click());
  await expect(panel).toHaveAttribute('data-state','ready');
  return JSON.parse(await panel.locator('pre').textContent());
}

test('failed sync keeps the Trip, ticket and queued edit after sign-in and recovers on retry',async({page,context,request})=>{
  const {tripId,eventId}=await(await request.post('/__test/reset')).json();
  await context.addCookies([{name:'browser-regression-access',value:'browser-regression',url:'http://localhost:4178',httpOnly:true}]);
  await page.goto(`/?porter-diagnostics=1#${tripId}`);
  const status=page.locator('#status');
  await expect(status).toHaveText('Sync complete');
  const initial=await diagnostics(page);
  expect(initial.lastSuccessfulSync).toBeTruthy();

  const requestId='11111111-1111-4111-8111-111111111112';
  const artifactRoute='**/client/artifacts/**';
  const changed=async route=>{
    const response=await route.fetch(),packet=await response.json();
    for(const artifact of packet.artifactManifest)artifact.version='changed';
    await route.fulfill({response,json:packet});
  };
  await page.route('**/client/trips/*/packet',changed);
  await page.route(artifactRoute,route=>route.fulfill({
    status:404,json:{code:'not_found',message:'private artifact path'},
    headers:{'X-Request-ID':requestId},
  }));
  await page.route('**/auth/login',route=>route.fulfill({status:200,json:{ok:true}}));
  await page.locator('#account').tap();
  await page.locator('#sign-in-dialog [name=email]').fill('test@example.invalid');
  await page.locator('#sign-in-dialog [name=password]').fill('synthetic');
  await page.locator('#sign-in-dialog button[type=submit]').tap();
  await expect(status).toContainText('required offline artifact');
  const failed=await diagnostics(page);
  expect(failed.authentication).toMatchObject({operation:'login',state:'succeeded'});
  expect(failed.syncAttempt).toMatchObject({state:'failed',failure:{phase:'artifact_retrieval',category:'artifact',status:404,requestId}});
  expect(failed.authentication.handoff.stage).toBe('sync_failed');
  expect(failed.authentication.handoff.intentId).toBe(failed.syncAttempt.intentId);
  expect(failed.lastSuccessfulSync).toBe(initial.lastSuccessfulSync);
  expect(JSON.stringify(failed)).not.toContain('private artifact path');

  await page.locator(`[data-tickets="${eventId}"]`).tap();
  await expect(page.locator('#door canvas')).toBeVisible();
  const mutationRoute='**/client/mutate';
  // Dialog release can trigger a replay independently of manual Sync.
  await page.route(mutationRoute,route=>route.fulfill({status:503,json:{code:'backend_error'}}));
  await page.locator('#door #close').tap();
  await page.evaluate(async id=>{
    const db=await new Promise((resolve,reject)=>{
      const request=indexedDB.open('porter-v0');
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    });
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('mutations','readwrite');
      tx.oncomplete=resolve;
      tx.onerror=()=>reject(tx.error);
      tx.objectStore('mutations').put({
        id:'retry-draft',operation:'createKnowledge',sequence:1,
        arguments:{tripId:id,knowledge:{title:'Draft retained across failure'}},
      });
    });
    db.close();
  },tripId);
  await page.locator('#refresh').tap();
  await expect(status).toContainText('required offline artifact');
  expect((await diagnostics(page)).pendingMutations).toBe(1);
  await page.unroute(artifactRoute);
  await page.unroute('**/client/trips/*/packet',changed);
  const packetRoute='**/client/trips/*/packet';
  await page.route(packetRoute,route=>route.fulfill({status:404,json:{code:'not_found'}}));
  await page.locator('#refresh').tap();
  await expect(status).toContainText('Trip could not be retrieved');
  expect((await diagnostics(page)).syncAttempt.failure).toMatchObject({phase:'trip_retrieval',category:'trip',status:404});
  await page.unroute(packetRoute);
  await page.route(packetRoute,route=>route.abort());
  await page.locator('#refresh').tap();
  await expect(status).toContainText('connection was interrupted');
  const disconnected=await diagnostics(page);
  expect(disconnected.syncAttempt.failure).toMatchObject({phase:'trip_retrieval',category:'network'});
  expect(disconnected.lastSuccessfulSync).toBe(initial.lastSuccessfulSync);
  expect(disconnected.pendingMutations).toBe(1);
  await page.unroute(packetRoute);
  await page.unroute(mutationRoute);
  await page.locator('#refresh').tap();
  await expect(status).toHaveText('Sync complete');
  const recovered=await diagnostics(page);
  expect(recovered.syncAttempt.state).toBe('succeeded');
  expect(recovered.syncAttempt.id).not.toBe(failed.syncAttempt.id);
  expect(recovered.lastSuccessfulSync).not.toBe(initial.lastSuccessfulSync);
  expect(recovered.pendingMutations).toBe(0);
  const saved=await(await request.get('/__test/aggregate')).json();
  expect(saved.knowledge.filter(item=>item.title==='Draft retained across failure')).toHaveLength(1);
});

for(const transition of [null,'login','logout','local logout'])test(transition ? transition+' transition supersedes sign-in during identity verification' : 'manual Sync joins the accepted login until verified identity and one successful packet commit',async({page,context,request})=>{
  const {tripId}=await(await request.post('/__test/reset')).json();
  await context.addCookies([{name:'browser-regression-access',value:'browser-regression',url:'http://localhost:4178',httpOnly:true}]);
  await page.goto('/?porter-diagnostics=1#'+tripId);
  await expect(page.locator('#status')).toHaveText('Sync complete');
  await page.route('**/auth/login',route=>route.fulfill({json:{ok:true}}));
  let releaseIdentity,packets=0;
  await page.route('**/client/identity',async route=>{
    await new Promise(resolve=>{releaseIdentity=resolve;});await route.continue();
  });
  page.on('request',r=>{if(new URL(r.url()).pathname.endsWith('/packet'))packets++;});
  await page.locator('#account').tap();
  await page.locator('#sign-in-dialog [name=email]').fill('test@example.invalid');
  await page.locator('#sign-in-dialog [name=password]').fill('synthetic');
  await page.locator('#sign-in-dialog button[type=submit]').tap();
  await expect.poll(()=>Boolean(releaseIdentity)).toBe(true);
  await page.locator('#refresh').tap();expect(packets).toBe(0);
  if(transition){
    if(transition==='local logout'){
      await page.route('**/auth/logout',route=>route.fulfill({json:{ok:true}}));
      await page.locator('#account').tap();
      await page.locator('#sign-in-dialog [data-logout]').tap();
    }else await page.evaluate(kind=>{
      const channel=new BroadcastChannel('porter-auth-change');
      channel.postMessage(kind);channel.close();
    },transition);
    await expect.poll(async()=>(await diagnostics(page)).authentication?.handoff?.stage).toBe('superseded');
    const finished=page.waitForResponse('**/client/identity');
    releaseIdentity();await finished;
    expect((await diagnostics(page)).authentication.handoff.stage).toBe('superseded');
    expect(packets).toBe(0);
    return;
  }
  releaseIdentity();
  await expect.poll(async()=>(await diagnostics(page)).authentication?.handoff?.stage).toBe('sync_completed');
  expect(packets).toBe(1);
});
